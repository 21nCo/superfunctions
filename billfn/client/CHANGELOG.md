# Changelog

## 0.9.2

- `@billfn/core` is now a peer dependency (`^0.9.0 || ^0.10.0`) instead of a regular dependency, so this package uses the app's own core. It now also accepts core 0.10: `@billfn/client` 0.9.0, the previous version on npm, accepted only `^0.9.0`. Apps must install `@billfn/core` themselves; npm warns or fails when an app pins an older core.
- New `createBillFnPlanSelection`: framework-neutral plan-selection state and actions over a client's catalog and entitlements. Its types are exported too: `BillFnPlanSelection`, `BillFnPlanSelectionOptions`, `BillFnPlanSelectionRefreshInput`, `BillFnPlanSelectionState`, `BillFnPlanOption`, `BillFnPlanPriceOption`, `BillFnPlanPriceBlock` and `BillFnSelectedPlan`.
- New `createBillFnCheckout`: framework-neutral billing-contact, checkout-launch and checkout-return state and actions over `createCheckout` and `verifyCheckout`. Its types are exported too: `BillFnCheckout`, `BillFnCheckoutOptions`, `BillFnCheckoutState`, `BillFnCheckoutLaunchInput`, `BillFnCheckoutLaunchStatus`, `BillFnCheckoutReturnInput`, `BillFnCheckoutReturnStatus`, `BillFnBillingContact`, `BillFnBillingContactErrors` and `BillFnBillingContactField`.
- New `toBillFnSubjectQuery`: turns a subject into the query for `getEntitlements` and `getUsage`.
