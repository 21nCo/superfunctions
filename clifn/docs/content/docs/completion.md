---
title: Shell completion
description: Generate and install static completions for bash, zsh and fish.
---

The starter has a `completion <shell>` command. For your own parser setup, call `fromCommander(program)` or `fromCac(cli)` on the registered command tree, or supply a `CompletionSpec` by hand for a parser such as `node:util.parseArgs`. CliFn reads parser objects structurally. Keep the parser in your own dependency list.

<!-- example -->
```ts
import assert from "node:assert/strict";
import { Command } from "commander";
import { completionInstructions, fromCommander, renderCompletion } from "@clifn/core/completion";

const program = new Command().name("my-cli");
program.command("hello").description("Say hello");

const { script, skipped } = renderCompletion(fromCommander(program), "bash");
assert.deepEqual(skipped, []);
assert.match(script, /hello/);
process.stdout.write(script);
for (const line of completionInstructions(program.name(), "bash")) {
  process.stderr.write(line + "\n");
}
```

Register the completion action on your program. In text mode stdout should contain the script and stderr can carry install instructions. Keep update checks off this action, since shell startup may run it. In JSON mode the starter returns `shell`, `script` and `instructions` as the result data.

Completion supports names, aliases, flags and static flag choices, with up to three levels of subcommands. Inspect `skipped` for unusable entries such as invalid names or excess depth. Unsupported shells fail with `CLIFN_COMPLETION_UNSUPPORTED_SHELL`. The scripts target bash 3.2 and newer, zsh and fish.

## Install for bash

With bash-completion 2, save the script in the user completion directory and open a new shell:

```sh
mkdir -p ~/.local/share/bash-completion/completions
my-cli completion bash > ~/.local/share/bash-completion/completions/my-cli
```

Alternatively, add `eval "$(my-cli completion bash)"` to `~/.bashrc` for a CLI you trust.

## Install for zsh

Save the generated file in a directory on `fpath`:

```sh
mkdir -p ~/.zfunc
my-cli completion zsh > ~/.zfunc/_my-cli
```

In `~/.zshrc`, add `fpath=(~/.zfunc $fpath)` before any `compinit` call. If the file has no call yet, put `autoload -Uz compinit && compinit` on the next line. Start a new shell. Use the filename from `completionInstructions` for another command name, since some names would collide with zsh's own functions.

## Install for fish

Save the script where fish can autoload it:

```fish
mkdir -p ~/.config/fish/completions
my-cli completion fish > ~/.config/fish/completions/my-cli.fish
```

The generator returns script text and instructions. You choose where to save them and when to regenerate them as the command tree changes.
