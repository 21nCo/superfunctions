# ReviewFn documentation site

This SvelteKit site uses DocsFn. Guides and the reference pages live in `content/docs` and are edited there. The Markdown guides in this directory are kept for existing repository links; the site no longer copies them, so update both when a contract changes.

From the repository root:

```sh
npm exec -- turbo run build --filter=@reviewfn/docs
npm --workspace @reviewfn/docs run dev
```

The filtered Turbo build prepares declared workspace dependency exports before building the site and regenerating `static/llms.txt` and `static/llms-full.txt`. Vite and CLI consumers use those public exports, not SearchFn source aliases, so run the Turbo build before a direct `dev` or `build` on a fresh install. After that build, validate the site:

```sh
npm exec --workspace @reviewfn/docs -- docsfn validate --root .
```

The site defaults to port 6014. The public documentation route is `/docs`.

The LLM resources are served at `/docs/llms.txt` and `/docs/llms-full.txt`. Cloudflare builds set `CLOUDFLARE_DOCS_PUBLIC_ORIGIN`, and generated links and the full-text page-index pointer use that origin. Without a public origin, committed artifacts link to the source files on the GitHub `dev` branch.
