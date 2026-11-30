import { AVATAR_VIEW_BOX, bodyPath, eyeColor, eyesOf } from "./bots/avatar.js";
import type { Expression, Look } from "./bots/contract.js";
import "./coworker-face.css";

// A coworker drawn in the page rather than as an image, so its face can
// change and move: it scans while it works and, unless its look is still,
// shifts and blinks now and then while it waits. The system setting to
// reduce motion stops all of it (coworker-face.css).
export function CoworkerFace({
  look,
  expression,
  working,
  className,
}: {
  look: Look;
  expression: Expression;
  working: boolean;
  className?: string;
}) {
  const ink = eyeColor(look.color);
  return (
    <svg
      viewBox={AVATAR_VIEW_BOX}
      aria-hidden="true"
      className={className}
      data-1ma-coworker-face={expression}
      data-1ma-coworker-motion={working ? "working" : look.motion}
    >
      <g className="ma-coworker-body">
        <path d={bodyPath(look.shape)} fill={look.color} />
        <g className="ma-coworker-eyes">
          {eyesOf(look.shape, expression).map((eye, index) => (
            <path
              key={index}
              transform={`translate(${eye.x} ${eye.y}) matrix(${eye.matrix})`}
              d={eye.d}
              fill={ink}
              opacity={eye.opacity < 1 ? eye.opacity : undefined}
            />
          ))}
        </g>
      </g>
    </svg>
  );
}
