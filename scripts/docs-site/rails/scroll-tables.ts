// Wraps each table in a labelled, focusable scroll region so a wide table scrolls inside
// the column on phones and keyboard users (Safari included) can reach its clipped columns.
export function scrollTables(node: HTMLElement) {
  for (const table of Array.from(node.querySelectorAll("table"))) {
    if (table.parentElement?.classList.contains("rails-table-scroll")) continue;
    const wrapper = document.createElement("div");
    wrapper.className = "rails-table-scroll";
    wrapper.tabIndex = 0;
    wrapper.setAttribute("role", "region");
    wrapper.setAttribute("aria-label", tableLabel(table));
    table.before(wrapper);
    wrapper.append(table);
  }
}

function tableLabel(table: HTMLTableElement): string {
  const caption = table.caption?.textContent?.trim();
  if (caption) return caption;
  // The nearest heading before the table names it, else its first header cell.
  let el: Element | null = table.closest(".rails-table-scroll") ?? table;
  while (el) {
    let prev = el.previousElementSibling;
    while (prev) {
      if (/^H[1-6]$/.test(prev.tagName) && prev.textContent?.trim()) return `${prev.textContent.trim()} table`;
      prev = prev.previousElementSibling;
    }
    el = el.parentElement;
    if (el?.classList.contains("rails-home-body")) break;
  }
  const head = table.querySelector("th")?.textContent?.trim();
  return head ? `${head} table` : "Table";
}
