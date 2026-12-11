---
title: Swift SDK
description: The Swift package for iOS / macOS — bearer-token sessions, native Sign in with Apple, web→native handoff, and SwiftUI helpers.
---

# Swift SDK

The authfn Swift client ships as Swift Package Manager products in the repository's root package. It targets:

- **iOS** 16 or later (including iPadOS) and **macOS** 13 or later.
- **Bearer-token sessions** by default (cookies aren't well-suited for Apple platforms).
- **Native Apple Sign-In** via `AuthenticationServices`.
- **Web → native handoff** with two host modes.

```swift
.package(url: "https://github.com/21nCo/superfunctions.git", branch: "dev"),
```

The Swift client has no tagged release yet, so SwiftPM can't resolve a version range. Track the `dev` branch, or pin a commit with `revision: "<commit sha>"` for reproducible builds.

Products:

- `AuthFnClient` — the core client. Talks to a remote authfn kernel.
- `AuthFnSwiftUI` — `@MainActor` `ObservableObject`s for SwiftUI binding.
- `AuthFnWebViewBridgeHost` — `WKScriptMessageHandler` that bridges a hosted web view to native handoff.

## AuthFnClient

```swift
import AuthFnClient

let client = AuthFnClient(
    configuration: AuthFnConfiguration(
        defaultRegionId: "us-east-1",
        baseURL: URL(string: "https://api.example.com/auth")!
        // cookiePrefix: "authfn", urlSession: .shared are the defaults
    ),
    credentialStore: AuthFnKeychainCredentialStore()    // default: AuthFnInMemoryCredentialStore()
)
```

For a multi-region deployment, pass `resolveBaseURL: { regionId in ... }` instead of `baseURL`, so each region id maps to its own server.

## API surface

```swift
let credential = try await client.signInWithPassword(email: "ada@example.com", password: "...")
let created = try await client.signUpWithPassword(email: "ada@example.com", password: "...")

try await client.sendOtp(email: "ada@example.com")                      // purpose defaults to "sign-in"
let viaOtp = try await client.verifyOtp(email: "ada@example.com", code: "123456")

try await client.sendOtp(email: "ada@example.com", purpose: "verify-email") // a separate code
let verified = try await client.verifyEmail(email: "ada@example.com", code: "654321")

let region = try await client.lookupRegion(identifier: "ada@example.com")
let runtime = try await client.runtime()

let stored = try await client.storedCredential()   // AuthFnSessionCredential?
try await client.signOut()                           // clears the stored credential
```

Sign-in methods return an `AuthFnSessionCredential` (`session` and bearer `token`) and save it in the credential store. Calls that fail throw `AuthFnError`: `.server(code:message:)` carries the wire error code (for example `AUTHFN_RATE_LIMITED`), and `.invalidResponse`, `.missingToken` and `.unauthenticated` cover client-side failures.

The Swift client covers sign-in, sign-up, OTP, email verification, regions, Apple sign-in and handoff. Session listing, API keys and two-factor management are not in the Swift client yet; call those routes from your server or through `@authfn/client`.

## Native Sign in with Apple

```swift
let accountBaseURL = URL(string: "https://api.example.com")!

let start = try await client.startNativeAppleSignIn(
    accountBaseURL: accountBaseURL,
    returnTo: "myapp://signed-in"          // handoffMode defaults to "session-token"
)

// Run ASAuthorizationController with start.nonce, then:

guard
    let identityTokenData = appleIDCredential.identityToken,
    let identityToken = String(data: identityTokenData, encoding: .utf8)
else {
    return   // Apple returned no identity token: treat the sign-in as failed
}

let result = try await client.completeNativeAppleSignIn(
    accountBaseURL: accountBaseURL,
    stateId: start.stateId,
    identityToken: identityToken,
    authorizationCode: appleIDCredential.authorizationCode.map { String(decoding: $0, as: UTF8.self) },
    user: AuthFnNativeAppleUser(email: appleIDCredential.email)   // Apple sends it on first sign-in only
)
```

When the result has a `session`, the client stores it with `result.token`. On iOS and iPadOS, `AuthFnNativeAppleSignInCoordinator` (in `AuthFnClient`) runs the `ASAuthorizationController` part for you. It isn't built for macOS; there, run `ASAuthorizationController` yourself and pass the credential to the client as above.

## Web → native handoff

When your app hosts an `ASWebAuthenticationSession` for sign-in, configure your authfn server with `defaultHandoffMode: 'session-token'`. The callback redirects to `myapp://signed-in?code=<handoff-code>`. Exchange that code for a credential:

```swift
let credential = try await client.exchangeNativeHandoff(
    code: handoffCode,
    accountBaseURL: accountBaseURL,
    device: ["os": ProcessInfo.processInfo.operatingSystemVersionString]
)
```

`exchangeNativeHandoff(code:regionId:device:)` does the same against the configured region's base URL.

For a `WKWebView`-hosted sign-in, install `AuthFnWebViewBridgeHost` with the origins of your own web pages:

```swift
import AuthFnWebViewBridgeHost

let bridge = AuthFnWebViewBridgeHost(
    webView: webView,
    client: client,
    trustedOrigins: [URL(string: "https://app.example.com")!]
)
bridge.install(on: webView.configuration.userContentController)
```

The bridge listens for `postMessage` from the main frame of a trusted page, exchanges the code, and stores the credential. Messages from any other page are ignored; see [Native handoff](../plugins/native-handoff) for the origin rules.

## SwiftUI integration

```swift
import AuthFnSwiftUI

struct ContentView: View {
    @StateObject private var session = AuthFnSessionModel(client: client)

    var body: some View {
        Group {
            if let credential = session.credential {
                AuthenticatedView(session: credential.session)
            } else {
                SignInView()
            }
        }
        .task { await session.refresh() }
    }
}
```

`AuthFnSessionModel` is a `@MainActor` `ObservableObject`. It publishes `credential`, `isAuthenticated` and `error`. `refresh()` reloads the credential from the store (call it after a sign-in), and `signOut()` clears it.

## Token storage

Bearer tokens are sensitive. The default store is in-memory (`AuthFnInMemoryCredentialStore`). For shipping apps, use the Keychain-backed store that `AuthFnClient` ships:

```swift
let store = AuthFnKeychainCredentialStore(service: "com.example.app.auth", account: "session")
```

Both arguments are optional (they default to `"authfn"` and `"session"`). To store tokens somewhere else, implement `AuthFnCredentialStore`:

```swift
struct MyCredentialStore: AuthFnCredentialStore {
    func loadCredential() async throws -> AuthFnSessionCredential? { /* read */ }
    func saveCredential(_ credential: AuthFnSessionCredential) async throws { /* write */ }
    func clearCredential() async throws { /* delete */ }
}
```

## Test harnesses

`AuthFnConfiguration` takes a `urlSession`. In unit tests, pass a session configured with a `URLProtocol` subclass that stubs responses.

## Related

- [Quickstart → Swift](../quickstart/swift)
- [Plugins → Native handoff](../plugins/native-handoff)
- [Plugins → Social OAuth → Apple](../plugins/social-oauth/apple)
- [Recipes → Native mobile handoff](../recipes/native-mobile-handoff)
