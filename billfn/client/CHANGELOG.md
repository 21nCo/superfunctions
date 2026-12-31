# Changelog

## 0.9.2

- `@billfn/core` is now a peer dependency (`^0.9.0 || ^0.10.0`) instead of a regular dependency, so this package uses the app's own core. The accepted versions are unchanged. Apps must install `@billfn/core` themselves; npm warns or fails when an app pins an older core.
- New `createBillFnPlanSelection`: framework-neutral plan-selection state and actions over a client's catalog and entitlements. Its types are exported too: `BillFnPlanSelection`, `BillFnPlanSelectionOptions`, `BillFnPlanSelectionRefreshInput`, `BillFnPlanSelectionState`, `BillFnPlanOption`, `BillFnPlanPriceOption`, `BillFnPlanPriceBlock` and `BillFnSelectedPlan`.
- New `createBillFnCheckout`: framework-neutral billing-contact, checkout-launch and checkout-return state and actions over `createCheckout` and `verifyCheckout`. Its types are exported too: `BillFnCheckout`, `BillFnCheckoutOptions`, `BillFnCheckoutState`, `BillFnCheckoutLaunchInput`, `BillFnCheckoutLaunchStatus`, `BillFnCheckoutReturnInput`, `BillFnCheckoutReturnStatus`, `BillFnBillingContact`, `BillFnBillingContactErrors` and `BillFnBillingContactField`.
- New `createBillFnSubscriptionSummary`: framework-neutral current-plan, billing-summary and plan-change state and actions over `getCatalog`, `getEntitlements`, `getUsage` and `changeSubscription`. Its types are exported too: `BillFnSubscriptionSummary`, `BillFnSubscriptionSummaryState`, `BillFnSubscriptionSummaryData`, `BillFnSubscriptionSummaryStatus`, `BillFnCurrentPlan`, `BillFnBillingSummary`, `BillFnPlanChangeInput` and `BillFnPlanChangeStatus`.
- New `toBillFnSubjectQuery`: turns a subject into the query for `getEntitlements` and `getUsage`.
