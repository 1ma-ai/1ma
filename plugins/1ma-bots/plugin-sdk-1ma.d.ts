// The registry copies in components/ were taken from bb with 1ma's patch
// series, whose SDK has members the published @get-bb/plugin-sdk lacks. 1ma's
// runtime provides them, so they are declared here for type checking only.
import "@get-bb/plugin-sdk/app";

declare module "@get-bb/plugin-sdk/app" {
  interface ExperimentalQuestionFormHost {
    registerPromptAbove?(prompt: string): () => void;
  }
}
