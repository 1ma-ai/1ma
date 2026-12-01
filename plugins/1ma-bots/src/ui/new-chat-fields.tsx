import {
  experimental_PermissionModePicker as PermissionModePicker,
  experimental_ProviderModelPicker as ProviderModelPicker,
  experimental_useProviders as useProviders,
  experimental_useSidebarThreads as useSidebarThreads,
} from "@get-bb/plugin-sdk/app";
import { Textarea } from "@/components/ui/textarea";
import { strings } from "../../strings.js";
import { WORKPLACES, type ChatDefaults, type NewChat } from "../contract.js";
import { FIRST_MESSAGE_MAX } from "../limits.js";
import { Field } from "./field.js";

const text = strings.newChat;
const LAST = "last";
const HERE = "here";

function Choice({
  id,
  value,
  options,
  onChange,
}: {
  id: string;
  value: string | undefined;
  options: readonly { value: string; label: string }[];
  onChange: (value: string | undefined) => void;
}) {
  return (
    <select
      id={id}
      value={value ?? LAST}
      onChange={(event) => onChange(event.target.value === LAST ? undefined : event.target.value)}
      className="h-8 min-w-0 rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-md:pointer-coarse:h-10 max-md:pointer-coarse:text-base"
    >
      <option value={LAST}>{text.lastTime}</option>
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

const hereOption = [{ value: HERE, label: text.setHere }];

export function NewChatFields({
  value,
  last,
  onChange,
  lastTime,
}: {
  value: NewChat;
  last: ChatDefaults | null;
  onChange: (value: NewChat) => void;
  lastTime: React.ReactNode;
}) {
  const { projects, status } = useSidebarThreads();
  const { providers } = useProviders();
  const providerId =
    value.execution?.providerId ??
    last?.providerId ??
    providers.find((provider) => provider.available)?.id ??
    "";
  const projectOptions = projects.map((project) => ({
    value: project.id,
    label: project.isPersonal ? text.noProject : project.name,
  }));
  if (
    value.projectId !== undefined &&
    !projects.some((project) => project.id === value.projectId)
  ) {
    projectOptions.push({
      value: value.projectId,
      label: status === "ready" ? text.missingProject : "…",
    });
  }
  return (
    <fieldset className="flex flex-col gap-4">
      <legend className="mb-1.5 text-sm font-medium">{text.title}</legend>
      <div className="flex flex-col gap-1.5 text-xs text-muted-foreground">
        <p>{text.hint}</p>
        {lastTime}
      </div>
      <Field id="bot-new-chat-project" label={text.project}>
        <Choice
          id="bot-new-chat-project"
          value={value.projectId}
          options={projectOptions}
          onChange={(projectId) => onChange({ ...value, projectId })}
        />
      </Field>
      <Field id="bot-new-chat-model" label={text.model}>
        <div className="flex flex-wrap items-center gap-2">
          <Choice
            id="bot-new-chat-model"
            value={value.execution && HERE}
            options={hereOption}
            onChange={(choice) =>
              onChange({
                ...value,
                // Without a model bb's picker chooses the provider's default.
                execution:
                  choice === undefined
                    ? undefined
                    : {
                        providerId,
                        model: last?.model ?? "",
                        reasoningLevel: last?.reasoningLevel ?? "medium",
                        serviceTier: last?.serviceTier,
                      },
              })
            }
          />
          {value.execution ? (
            <ProviderModelPicker
              value={value.execution}
              onChange={(execution) => onChange({ ...value, execution })}
            />
          ) : null}
        </div>
      </Field>
      <Field id="bot-new-chat-permissions" label={text.permissions}>
        <div className="flex flex-wrap items-center gap-2">
          <Choice
            id="bot-new-chat-permissions"
            value={value.permissionMode && HERE}
            options={hereOption}
            onChange={(choice) =>
              onChange({
                ...value,
                permissionMode: choice === undefined ? undefined : (last?.permissionMode ?? "auto"),
              })
            }
          />
          {value.permissionMode ? (
            <PermissionModePicker
              providerId={providerId}
              value={value.permissionMode}
              align="start"
              onChange={(permissionMode) => onChange({ ...value, permissionMode })}
            />
          ) : null}
        </div>
      </Field>
      <Field id="bot-new-chat-workplace" label={text.workplace} hint={text.workplaceHint}>
        <Choice
          id="bot-new-chat-workplace"
          value={value.workplace}
          options={WORKPLACES.map((place) => ({ value: place, label: text.workplaces[place] }))}
          onChange={(choice) =>
            onChange({ ...value, workplace: WORKPLACES.find((place) => place === choice) })
          }
        />
      </Field>
      <Field id="bot-new-chat-message" label={text.firstMessage} hint={text.firstMessageHint}>
        <Textarea
          id="bot-new-chat-message"
          rows={3}
          maxLength={FIRST_MESSAGE_MAX}
          value={value.firstMessage ?? ""}
          onChange={(event) => onChange({ ...value, firstMessage: event.target.value })}
        />
      </Field>
    </fieldset>
  );
}
