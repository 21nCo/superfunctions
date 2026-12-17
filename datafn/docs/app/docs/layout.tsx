import { DocsSidebarFooter } from "@superfunctions/docs-theme";
import { DocsLayout } from "fumadocs-ui/layouts/docs";
import { baseOptions } from "@/app/layout.config";
import { source } from "@/lib/source";

type DocsLayoutProps = Parameters<typeof DocsLayout>[0];

export default function Layout({ children }: { children: DocsLayoutProps["children"] }) {
  const pageTree = source.getPageTree() as Parameters<typeof DocsLayout>[0]["tree"];

  return (
    <DocsLayout
      tree={pageTree}
      {...baseOptions()}
      sidebar={{
        tabs: false,
        footer: <DocsSidebarFooter host="datafn.dev" />,
        banner: null,
      }}
    >
      {children}
    </DocsLayout>
  );
}
