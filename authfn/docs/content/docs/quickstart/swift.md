---
title: Swift (iOS / macOS)
description: Sign into authfn from a SwiftUI app using bearer tokens, native Apple Sign-In, and web ↔ native handoff.
---

# Swift quickstart

The authfn Swift client ships as Swift Package Manager products in the repository's root package. It speaks bearer tokens (no cookies), supports native Sign in with Apple, and ships a web → native handoff flow for apps that wrap a web sign-in.

## 1. Add the package

Add to your `Package.swift`:

```swift
.package(url: "https://github.com/21nCo/superfunctions.git", branch: "dev"),
```

The Swift client has no tagged release yet, so SwiftPM can't resolve a version range. Track the `dev` branch, or pin a commit with `revision: "<commit sha>"` for reproducible builds.

…and depend on the products you need:

```swift
.product(name: "AuthFnClient", package: "superfunctions"),
.product(name: "AuthFnSwiftUI", package: "superfunctions"), // optional, SwiftUI helpers
.product(name: "AuthFnWebViewBridgeHost", package: "superfunctions"), // optional, web handoff
```

## 2. Create a client

```swift
import AuthFnClient

let client = AuthFnClient(
    configuration: AuthFnConfiguration(
        defaultRegionId: "us-east-1",
        baseURL: URL(string: "https://api.example.com/auth")!
    )
)
```

## 3. Sign in with email and password

```swift
let credential = try await client.signInWithPassword(
    email: "ada@example.com",
    password: "correct horse battery staple"
)
print("Signed in as \(credential.session.primaryEmail ?? "?")")
```

`AuthFnClient` stores the bearer token in its `AuthFnCredentialStore`. The default is in-memory; pass `credentialStore: AuthFnKeychainCredentialStore()` for production.

## 4. Use the SwiftUI session model

```swift
import SwiftUI
import AuthFnClient
import AuthFnSwiftUI

struct ContentView: View {
    @StateObject private var session = AuthFnSessionModel(client: client)

    var body: some View {
        Group {
            if let credential = session.credential {
                Text("Signed in as \(credential.session.primaryEmail ?? "?")")
            } else {
                Button("Sign in") {
                    Task {
                        _ = try await client.signInWithPassword(email: "ada@example.com", password: "...")
                        await session.refresh()
                    }
                }
            }
        }
        .task { await session.refresh() }
    }
}
```

## 5. Native Apple Sign-In

The Swift client integrates with `ASAuthorizationAppleIDProvider` so you can keep the native flow without redirecting through a web view:

```swift
let accountBaseURL = URL(string: "https://api.example.com")!

let start = try await client.startNativeAppleSignIn(
    accountBaseURL: accountBaseURL,
    returnTo: "myapp://signed-in",
    handoffMode: "session-token"
)

// Run the AuthorizationController flow with start.nonce, etc.
// On success:
let result = try await client.completeNativeAppleSignIn(
    accountBaseURL: accountBaseURL,
    stateId: start.stateId,
    identityToken: identityToken,
    authorizationCode: authorizationCode,
    user: nil
)
```

## 6. Web → native handoff

When users sign in inside a web view, exchange the handoff code for a native bearer credential:

```swift
let credential = try await client.exchangeNativeHandoff(
    code: handoffCode,
    accountBaseURL: accountBaseURL,
    device: ["os": ProcessInfo.processInfo.operatingSystemVersionString]
)
```

The web view itself can be hosted by `AuthFnWebViewBridgeHost`, which posts the handoff code back to the host app via `WKScriptMessageHandler`.

## Next steps

- [SDKs → Swift](../sdk/swift) for the full Swift API reference.
- [Plugins → Native handoff](../plugins/native-handoff) for the server-side configuration.
- [Recipes → Native mobile handoff](../recipes/native-mobile-handoff) for an end-to-end walkthrough.
