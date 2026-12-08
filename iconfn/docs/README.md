# IconFn documentation site

This SvelteKit site uses DocsFn. The pages in `content/docs` are drawn from the README of `@iconfn/core` and `@iconfn/cli`; update them together.

From the repository root:

```sh
npm --workspace @iconfn/docs run dev
npm --workspace @iconfn/docs run build
```

The build regenerates `static/llms.txt` and `static/llms-full.txt`. In a workspace checkout, build through Turbo so the SearchFn workspaces the site imports are built first, then validate:

```sh
npm exec -- turbo run build --filter=@iconfn/docs...
npm exec --workspace @iconfn/docs -- docsfn validate --root .
```

The site defaults to port 6031. The public documentation route is `/docs`.

The LLM resources are served at `/docs/llms.txt` and `/docs/llms-full.txt`.
