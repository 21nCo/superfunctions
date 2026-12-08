# UIFn documentation site

This SvelteKit site uses DocsFn. The pages in `content/docs` are drawn from the README of the `@uifn/*` packages; update them together.

From the repository root, build the site through Turbo first, so the SearchFn workspaces it imports are built, then validate it:

```sh
npm exec -- turbo run build --filter=@uifn/docs...
npm exec --workspace @uifn/docs -- docsfn validate --root .
```

The build regenerates `static/llms.txt` and `static/llms-full.txt`. After that first build, run the dev server:

```sh
npm --workspace @uifn/docs run dev
```

The site defaults to port 6033. The public documentation route is `/docs`.

The LLM resources are served at `/docs/llms.txt` and `/docs/llms-full.txt`.
