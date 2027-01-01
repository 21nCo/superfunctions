# Changelog

## 0.0.9

- Reduced-motion alternatives must be finite, non-negative durations with an explicit `ms` or `s` unit. Replace unitless values such as `5` with a duration such as `5ms`, or use `0ms` to disable motion. Only color tokens may declare `contrastAgainst`. Remove it from number and other non-color tokens.
- `DesignToken` requires a string for a reduced-motion value. Write whole amounts such as `1ms` without a trailing decimal point.

## 0.0.8

- Accept optional tone emphasis and border colors and validate declared control borders at 3:1.

## 0.0.7

- Accept optional control.coarseSize dimension tokens.

## 0.0.6

- Compare text contrast against its budget before rounding the reported ratio.

## 0.0.5

- Add optional brand palette roles for subtle text, accent hover, and accent labels.

## 0.0.4

- Validate optional scrim, focus ring and info color roles.

## 0.0.3

- Import DTCG primitive tokens, with mode selection and semantic path mapping.

## 0.0.2

- Skip dollar-prefixed group metadata when walking tokens and report malformed leaves with their token path.
