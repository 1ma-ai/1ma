import { useState } from "react";
import { Button } from "@/components/ui/button";
import { strings } from "../../strings.js";
import { randomLook } from "../appearance.js";
import { avatarDataUrl } from "../avatar.js";
import { COLORS, EXPRESSIONS, MOTIONS, SHAPES, type Look } from "../contract.js";

type Tab = keyof typeof strings.look.tabs;
const TABS = Object.keys(strings.look.tabs) as Tab[];

export function LookImage({ look, size }: { look: Look; size: number }) {
  return <img src={avatarDataUrl(look)} width={size} height={size} alt="" className="shrink-0" />;
}

// The coworker's look, one part at a time, as Bots Sidebar shows it.
export function LookPicker({ look, onChange }: { look: Look; onChange: (look: Look) => void }) {
  const [tab, setTab] = useState<Tab>("color");
  const choice = (
    key: string,
    label: string,
    pressed: boolean,
    pick: () => void,
    preview: Look,
  ) => (
    <button
      key={key}
      type="button"
      className="flex h-10 items-center justify-center rounded-md hover:bg-accent aria-pressed:bg-accent aria-pressed:ring-1 aria-pressed:ring-foreground/30"
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      onClick={pick}
    >
      <LookImage look={preview} size={32} />
    </button>
  );
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-3">
        <div role="group" aria-label={strings.look.title} className="flex flex-wrap gap-1">
          {TABS.map((id) => (
            <Button
              key={id}
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 rounded-compact px-2 aria-pressed:bg-accent"
              aria-pressed={tab === id}
              onClick={() => setTab(id)}
            >
              {strings.look.tabs[id]}
            </Button>
          ))}
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="ml-auto"
          onClick={() => onChange(randomLook())}
        >
          {strings.randomAppearance}
        </Button>
      </div>
      {tab === "color" ? (
        <div role="group" aria-label={strings.look.tabs.color} className="flex flex-wrap gap-1.5">
          {COLORS.map((color) => (
            <button
              key={color}
              type="button"
              className="size-6 rounded-full border-2 border-background ring-offset-2 aria-pressed:ring-2 aria-pressed:ring-foreground"
              style={{ background: color }}
              title={strings.look.colors[color]}
              aria-label={strings.look.colors[color]}
              aria-pressed={look.color === color}
              onClick={() => onChange({ ...look, color })}
            />
          ))}
          <input
            type="color"
            className="size-6 cursor-pointer rounded-sm border-0 bg-transparent p-0"
            aria-label={strings.look.customColor}
            title={strings.look.customColor}
            value={look.color}
            onChange={(event) => onChange({ ...look, color: event.target.value })}
          />
        </div>
      ) : null}
      {tab === "shape" ? (
        <div role="group" aria-label={strings.look.tabs.shape} className="grid grid-cols-8 gap-1">
          {SHAPES.map((shape) =>
            choice(
              shape,
              strings.look.shapes[shape],
              look.shape === shape,
              () => onChange({ ...look, shape }),
              { ...look, shape },
            ),
          )}
        </div>
      ) : null}
      {tab === "expression" ? (
        <div
          role="group"
          aria-label={strings.look.tabs.expression}
          className="grid grid-cols-8 gap-1"
        >
          {EXPRESSIONS.map((expression) =>
            choice(
              expression,
              strings.look.expressions[expression],
              look.expression === expression,
              () => onChange({ ...look, expression }),
              { ...look, expression },
            ),
          )}
        </div>
      ) : null}
      {tab === "motion" ? (
        <div className="flex flex-col gap-1.5">
          <div role="group" aria-label={strings.look.tabs.motion} className="flex flex-wrap gap-1">
            {MOTIONS.map((motion) => (
              <Button
                key={motion}
                type="button"
                variant="outline"
                size="sm"
                className="aria-pressed:bg-accent"
                aria-pressed={look.motion === motion}
                onClick={() => onChange({ ...look, motion })}
              >
                {strings.look.motions[motion]}
              </Button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">{strings.look.motionHint}</p>
        </div>
      ) : null}
    </div>
  );
}
