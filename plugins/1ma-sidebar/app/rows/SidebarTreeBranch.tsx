import { getSidebarThreadGroupLineLeft } from "@/components/ui/sidebar-row-classes";

export type SidebarTreeBranchKind = "through" | "last";

export function getSidebarTreeBranchKind(
  index: number,
  count: number,
): SidebarTreeBranchKind {
  return index === count - 1 ? "last" : "through";
}

export function SidebarTreeBranch({ kind }: { kind: SidebarTreeBranchKind }) {
  return (
    <span
      aria-hidden="true"
      data-sidebar-tree-branch={kind}
      className="pointer-events-none absolute right-full -top-px bottom-0 w-2 text-border-hairline opacity-70"
    >
      {kind === "through" ? (
        <span className="absolute inset-y-0 start-0 w-px bg-current" />
      ) : null}
      <span className="absolute start-0 top-0 h-[calc(50%+1px)] w-full rounded-es-compact border-s border-b border-current" />
    </span>
  );
}

export function SidebarTreeLine({
  parentRowDepth,
}: {
  parentRowDepth: number;
}) {
  return (
    <span
      aria-hidden="true"
      data-sidebar-tree-line=""
      className="pointer-events-none absolute -top-0.5 bottom-0 m-0 w-px bg-border-hairline opacity-70"
      style={{ left: getSidebarThreadGroupLineLeft(parentRowDepth) }}
    />
  );
}
