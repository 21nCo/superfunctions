import { DocsSidebarFooter } from "@superfunctions/docs-theme";
import { DocsLayout } from "fumadocs-ui/layouts/docs";
import { baseOptions } from "@/app/layout.config";
import { source } from "@/lib/source";

type DocsLayoutProps = Parameters<typeof DocsLayout>[0];

export default function Layout({ children }: { children: DocsLayoutProps["children"] }) {
  const pageTree: DocsLayoutProps["tree"] = source.getPageTree();

  return (
    <DocsLayout
      tree={pageTree}
      {...baseOptions()}
      sidebar={{
        footer: <DocsSidebarFooter host="searchfn.com" />,
        banner: null,
      }}
    >
      {children}
    </DocsLayout>
  );
}
