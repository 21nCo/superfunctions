/** The site's content and origin, written by the content plugin in vite.config.ts. */
declare module "virtual:superfunctions-docs" {
  export const previewOrigin: string;
  const content: Record<string, string>;
  export default content;
}
