import Foundation

public final class AuthFnClient: Sendable {
    private let configuration: AuthFnConfiguration
    private let credentialStore: AuthFnCredentialStore
    private let regionCache: AuthFnRegionCache
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    public var cookiePrefix: String {
        configuration.cookiePrefix
    }

    public init(
        configuration: AuthFnConfiguration,
        credentialStore: AuthFnCredentialStore = AuthFnInMemoryCredentialStore(),
        regionCache: AuthFnRegionCache = AuthFnRegionCache()
    ) {
        self.configuration = configuration
        self.credentialStore = credentialStore
        self.regionCache = regionCache
    }

    public func runtime(regionId: String? = nil) async throws -> AuthFnRuntime {
        try await get(path: "/environment", regionId: regionId ?? configuration.defaultRegionId)
    }

    public func lookupRegion(identifier: String) async throws -> AuthFnRegion {
        let normalized = normalize(identifier)
        let region: AuthFnRegion = try await post(
            path: "/regions/lookup",
            regionId: configuration.defaultRegionId,
            body: ["identifier": normalized]
        )
        await regionCache.set(identifier: normalized, regionId: region.regionId, authority: region.authority)
        return region
    }

    public func signInWithPassword(email: String, password: String) async throws -> AuthFnSessionCredential {
        try await credentialFromRegionalRequest(identifier: email) { regionId in
            try await self.post(
                path: "/sign-in/password",
                regionId: regionId,
                body: [
                    "email": self.normalize(email),
                    "password": password,
                    "sessionMode": "bearer",
                ]
            )
        }
    }

    public func signUpWithPassword(email: String, password: String, profile: [String: String]? = nil) async throws -> AuthFnSessionCredential {
        var body: [String: Any] = [
            "email": normalize(email),
            "password": password,
            "sessionMode": "bearer",
        ]
        if let profile {
            body["profile"] = profile
        }
        let credential: AuthFnSessionCredential = try await post(
            path: "/sign-up/password",
            regionId: configuration.defaultRegionId,
            body: body
        )
        try await credentialStore.saveCredential(credential)
        return credential
    }

    public func sendOtp(email: String, purpose: String = "sign-in") async throws {
        let regionId = try await regionIdFor(identifier: email)
        let _: EmptyData = try await post(
            path: "/otp/send",
            regionId: regionId,
            body: [
                "email": normalize(email),
                "purpose": purpose,
            ]
        )
    }

    public func verifyOtp(email: String, code: String, purpose: String = "sign-in") async throws -> AuthFnSessionCredential {
        if purpose == "verify-email" {
            // Verifying an email issues no session, so this returns the stored
            // one, which must be this account's: checked before the code is
            // sent, so nothing happens on the server otherwise. To verify
            // without a session (which claims the account), use verifyEmail.
            guard let stored = try await credentialStore.loadCredential(),
                  stored.session.primaryEmail.map(normalize) == normalize(email) else {
                throw AuthFnError.unauthenticated
            }
            // requireAccountHolder: if the stored session is no longer live,
            // the server refuses before using the code instead of taking it as
            // someone else claiming the account.
            _ = try await verifyEmail(email: email, code: code, bearerToken: stored.token, requireAccountHolder: true)
            return stored
        }
        return try await credentialFromRegionalRequest(identifier: email) { regionId in
            try await self.post(
                path: "/otp/verify",
                regionId: regionId,
                body: [
                    "email": self.normalize(email),
                    "purpose": purpose,
                    "code": code,
                    "sessionMode": "bearer",
                ]
            )
        }
    }

    /// Verifies the email address with a `verify-email` code.
    ///
    /// By default this is the signed-in holder verifying their own address:
    /// the stored session is sent as a bearer token with
    /// `requireAccountHolder`, so if that session has expired or was revoked
    /// the server refuses the request and leaves the code unused, instead of
    /// taking it as someone else proving the mailbox (which removes
    /// everything set up on the account before). Without a stored session it
    /// throws `AuthFnError.unauthenticated` and sends nothing.
    ///
    /// Pass `claimAccount: true` to prove the mailbox without a session, on
    /// purpose: the server then removes the account's earlier setup if the
    /// address was not verified yet. Cookies are never sent.
    public func verifyEmail(email: String, code: String, claimAccount: Bool = false) async throws -> Bool {
        // An explicit claim does not read the credential store, so a store
        // that cannot be read does not stand in its way.
        let storedToken = claimAccount ? nil : try await credentialStore.loadCredential()?.token
        guard let plan = Self.emailVerificationPlan(storedToken: storedToken, claimAccount: claimAccount) else {
            throw AuthFnError.unauthenticated
        }
        return try await verifyEmail(email: email, code: code, bearerToken: plan.bearerToken, requireAccountHolder: plan.requireAccountHolder)
    }

    /// What `verifyEmail` sends: an explicit claim sends no session and no
    /// guard; otherwise the stored session is required and sent with the
    /// guard. Nil means there is no session to verify with.
    static func emailVerificationPlan(storedToken: String?, claimAccount: Bool) -> (bearerToken: String?, requireAccountHolder: Bool)? {
        if claimAccount {
            return (nil, false)
        }
        guard let storedToken else {
            return nil
        }
        return (storedToken, true)
    }

    private func verifyEmail(
        email: String,
        code: String,
        bearerToken holderToken: String?,
        requireAccountHolder: Bool
    ) async throws -> Bool {
        let regionId = try await regionIdFor(identifier: email)
        var body: [String: Any] = [
            "email": normalize(email),
            "purpose": "verify-email",
            "code": code,
        ]
        if requireAccountHolder {
            body["requireAccountHolder"] = true
        }
        let result: AuthFnEmailVerification = try await post(
            path: "/otp/verify",
            regionId: regionId,
            body: body,
            bearerToken: holderToken,
            sendCookies: false
        )
        return result.verified
    }

    public func startWebHandoff(returnTo: String = "/") async throws -> AuthFnHandoffStart {
        let credential = try await requireCredential()
        return try await post(
            path: "/handoff/web/start",
            regionId: credential.session.regionId ?? configuration.defaultRegionId,
            body: ["returnTo": returnTo],
            bearerToken: credential.token
        )
    }

    public func exchangeNativeHandoff(code: String, regionId: String? = nil, device: [String: String] = [:]) async throws -> AuthFnSessionCredential {
        let credential: AuthFnSessionCredential = try await post(
            path: "/handoff/native/exchange",
            regionId: regionId ?? configuration.defaultRegionId,
            body: [
                "code": code,
                "device": device,
            ]
        )
        try await credentialStore.saveCredential(credential)
        return credential
    }

    public func exchangeNativeHandoff(
        code: String,
        accountBaseURL: URL,
        device: [String: String] = [:]
    ) async throws -> AuthFnSessionCredential {
        let credential: AuthFnSessionCredential = try await post(
            url: authURL(accountBaseURL: accountBaseURL, path: "/handoff/native/exchange"),
            body: [
                "code": code,
                "device": device,
            ]
        )
        try await credentialStore.saveCredential(credential)
        return credential
    }

    public func requestWidgetToken(
        sessionToken: String,
        accountBaseURL: URL
    ) async throws -> AuthFnWidgetToken {
        try await post(
            url: authURL(accountBaseURL: accountBaseURL, path: "/widget-token"),
            body: [:],
            bearerToken: sessionToken
        )
    }

    public func startNativeAppleSignIn(
        accountBaseURL: URL,
        returnTo: String,
        handoffMode: String = "session-token"
    ) async throws -> AuthFnNativeAppleSignInStart {
        try await post(
            url: authURL(accountBaseURL: accountBaseURL, path: "/social/native/apple/start"),
            body: [
                "returnTo": returnTo,
                "handoffMode": handoffMode,
            ]
        )
    }

    public func completeNativeAppleSignIn(
        accountBaseURL: URL,
        stateId: String,
        identityToken: String,
        authorizationCode: String?,
        user: AuthFnNativeAppleUser? = nil,
        device: [String: String] = [:]
    ) async throws -> AuthFnNativeAppleSignInResult {
        var body: [String: Any] = [
            "stateId": stateId,
            "identityToken": identityToken,
            "device": device,
        ]
        if let authorizationCode {
            body["authorizationCode"] = authorizationCode
        }
        if let user {
            let userData = try encoder.encode(user)
            body["user"] = try JSONSerialization.jsonObject(with: userData)
        }
        let result: AuthFnNativeAppleSignInResult = try await post(
            url: authURL(accountBaseURL: accountBaseURL, path: "/social/native/apple/complete"),
            body: body
        )
        if let session = result.session {
            try await credentialStore.saveCredential(AuthFnSessionCredential(session: session, token: result.token))
        }
        return result
    }

    public func signOut() async throws {
        try await credentialStore.clearCredential()
    }

    public func storedCredential() async throws -> AuthFnSessionCredential? {
        try await credentialStore.loadCredential()
    }

    private func credentialFromRegionalRequest(
        identifier: String,
        operation: @escaping @Sendable (String) async throws -> AuthFnSessionCredential
    ) async throws -> AuthFnSessionCredential {
        do {
            let credential = try await operation(try await regionIdFor(identifier: identifier))
            try await credentialStore.saveCredential(credential)
            return credential
        } catch AuthFnError.server(let code, _) where code == "AUTHFN_REGION_MISMATCH" {
            _ = try await lookupRegion(identifier: identifier)
            let credential = try await operation(try await regionIdFor(identifier: identifier))
            try await credentialStore.saveCredential(credential)
            return credential
        } catch {
            throw error
        }
    }

    private func regionIdFor(identifier: String) async throws -> String {
        if let cached = await regionCache.get(identifier: identifier) {
            return cached.regionId
        }
        return try await lookupRegion(identifier: identifier).regionId
    }

    private func requireCredential() async throws -> AuthFnSessionCredential {
        guard let credential = try await credentialStore.loadCredential() else {
            throw AuthFnError.unauthenticated
        }
        return credential
    }

    private func get<T: Decodable>(path: String, regionId: String) async throws -> T {
        var request = URLRequest(url: configuration.resolveBaseURL(regionId).appendingPathComponent(String(path.dropFirst())))
        request.httpMethod = "GET"
        return try await send(request)
    }

    private func post<T: Decodable>(
        path: String,
        regionId: String,
        body: [String: Any],
        bearerToken: String? = nil,
        sendCookies: Bool = true
    ) async throws -> T {
        var request = URLRequest(url: configuration.resolveBaseURL(regionId).appendingPathComponent(String(path.dropFirst())))
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = sendCookies
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        if let bearerToken {
            request.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "authorization")
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        return try await send(request)
    }

    private func post<T: Decodable>(url: URL, body: [String: Any], bearerToken: String? = nil) async throws -> T {
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.setValue("application/json", forHTTPHeaderField: "accept")
        if let bearerToken {
            request.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "authorization")
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        return try await send(request)
    }

    private func send<T: Decodable>(_ request: URLRequest) async throws -> T {
        let (data, _) = try await configuration.urlSession.data(for: request)
        let envelope = try decoder.decode(AuthFnEnvelope<T>.self, from: data)
        if envelope.ok {
            if let data = envelope.data {
                return data
            }
            if T.self == EmptyData.self {
                return EmptyData() as! T
            }
        }
        if let error = envelope.error {
            throw AuthFnError.server(code: error.code, message: error.message)
        }
        throw AuthFnError.invalidResponse
    }

    private func normalize(_ identifier: String) -> String {
        identifier.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private func authURL(accountBaseURL: URL, path: String) -> URL {
        var url = accountBaseURL
        url.appendPathComponent("auth")
        url.appendPathComponent(path.hasPrefix("/") ? String(path.dropFirst()) : path)
        return url
    }
}

private struct EmptyData: Decodable {}

private struct AuthFnEmailVerification: Decodable {
    var verified: Bool
}
// TEMP: CodeQL Swift trigger check, revert before merge
