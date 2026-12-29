# Changelog

## 0.0.9

- Re-exports `@memoryfn/core` 0.0.9: the OpenAI providers now run on LangFn, the `openai` package is no longer a dependency, and OpenAI requests have a ten-minute time limit and are retried up to twice. Classified OpenAI request failures throw LangFn errors instead of error classes from the `openai` package.
