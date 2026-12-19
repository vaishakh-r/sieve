export interface StepResult {
  ok: boolean;
  steps: { label: string; ok: boolean; detail?: string }[];
  /** Manual instructions when automation could not finish. */
  manual?: string;
}

export interface IosSimulator {
  udid: string;
  name: string;
  runtime: string;
  state: string;
}

export interface AndroidDevice {
  serial: string;
  model: string;
  emulator: boolean;
  state: string;
}
