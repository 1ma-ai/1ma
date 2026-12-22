import { Label } from "@/components/ui/label";

// A native select: a field, so it takes the shared Input's corner, shadow and
// inner line (desktop/design/README.md).
export const NATIVE_SELECT_CLASS =
  "h-8 min-w-0 max-w-full rounded-md border border-input bg-background px-2 text-sm shadow-xs inset-shadow-[0_-1px_rgb(0_0_0/4%)] dark:inset-shadow-[0_1px_rgb(255_255_255/6%)] focus-visible:shadow-none focus-visible:inset-shadow-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-md:pointer-coarse:h-10 max-md:pointer-coarse:text-base";

export function Field({
  id,
  label,
  hint,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}
