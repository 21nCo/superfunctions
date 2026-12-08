# @iconfn/cli

Run the command-line interface for the IconFn build-time icon pipeline.

```sh
npm install --save-dev @iconfn/cli
```

If the project also installs `iconfn`, keep both packages at the same version.
To run a different CLI version for a one-off task, invoke it from a separate
directory and pass `--config` with the path to the project configuration.

<!-- region:commands -->
Run these commands in the project that holds `iconfn.config.json` and its icon sets.

```sh
npx iconfn generate
npx iconfn generate --check
npx iconfn add lucide:arrow-right
npx iconfn search arrow --set lucide
npx iconfn list
npx iconfn diff
npx iconfn check
npx iconfn --version
```

Use `--config path` to select a configuration. `generate --check` compares the
committed output with the configuration and installed sets. `check` reports
missing and unused icon references in your source files.
<!-- endregion:commands -->
