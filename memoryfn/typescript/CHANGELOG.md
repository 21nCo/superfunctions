# Changelog

## 0.0.9

- The OpenAI embedding and extraction providers now run on LangFn, and the `openai` package is no longer a dependency. The settings of these providers and the stored vectors are unchanged, so no migration is needed.
- Each OpenAI request has a ten-minute time limit and is retried up to twice after a timeout, a connection failure or an HTTP 408, 409, 429 or 5xx response, unless OpenAI sends `x-should-retry: false`. A body-read timeout on a non-retryable HTTP response surfaces its status without retrying. The [embeddings and extraction page](https://github.com/21nCo/superfunctions/blob/dev/memoryfn/docs/content/docs/embeddings-and-extraction.md) has the details.
- **Behaviour change:** classified OpenAI request failures throw LangFn errors instead of error classes from the `openai` package. If your app checks for one of those classes, update the check. HTTP errors still have the numeric `status` field. A successful response with malformed JSON can throw a `SyntaxError`. The OpenAI SDK's debug logging is gone.
