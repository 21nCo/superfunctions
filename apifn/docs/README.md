# ApiFn documentation site

This SvelteKit site uses DocsFn. The guides in `content/docs` were ported from the earlier ApiFn docs, and the pages in `content/docs/reference` are drawn from the package READMEs under `apifn/`; update them together.

From the repository root, build the site through Turbo first, so the SearchFn workspaces it imports are built, then validate it:

```sh
npm exec -- turbo run build --filter=@apifn/docs...
npm exec --workspace @apifn/docs -- docsfn validate --root .
```

The build regenerates `static/llms.txt` and `static/llms-full.txt`. After that first build, run the dev server:

```sh
npm --workspace @apifn/docs run dev
```

The site defaults to port 6035. The public documentation route is `/docs`.

The LLM resources are served at `/docs/llms.txt` and `/docs/llms-full.txt`.
