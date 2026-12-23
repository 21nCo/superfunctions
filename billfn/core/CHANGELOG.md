# Changelog

## Unreleased

- Breaking. The HTTP checkout route rejects caller-supplied return URLs by
  default. List the permitted origins in `checkout.allowedReturnOrigins` or
  explicitly allow caller-chosen origins with `checkout.allowAnyReturnUrl`.
- Breaking. The HTTP checkout route ignores the body's `customer` object,
  including any billing address. Use `auth.resolveCustomer` to supply the
  customer's email and name. A trusted server can pass a billing address to
  `billfn.createCheckout()` directly. Deployments with trusted HTTP callers can
  accept their `customer` object by setting `checkout.allowClientCustomer`.
- An Apple refund of an older charge no longer undoes access restored while
  StoreKit was being read, and a newer event on another charge no longer settles
  a refund notice without a StoreKit read. A late refund of a charge the
  subscription replaced leaves the newer charge and its period in place, and a
  reversal of a refunded renewal is ordered by that renewal's own refund.
