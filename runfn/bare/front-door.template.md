# RunFn

RunFn gives you one interface to start a machine, run commands, copy files and confirm that it has stopped.

## Install

```sh
npm install runfn
```

## Quick start

<!-- include ../core/README.md#usage -->

## Machine lifetimes

<!-- include ../core/README.md#lifetime -->

## Errors and files

<!-- include ../core/README.md#operations -->

## Adapter capabilities

<!-- include ../core/README.md#capabilities -->

## Packages

| Package | What it provides |
| --- | --- |
| `runfn` | The RunFn SDK and its machine API |
| `@runfn/core` | The same SDK, plus archive helpers and an adapter contract test suite |
| `@runfn/ssh` | The SSH adapter for a trusted Linux machine with a fixed host key |
