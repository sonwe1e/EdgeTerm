import { readJsonSetting, saveSetting } from "./settingsStorage";
import { RESOURCE_MONITOR_KEY } from "./persistKeys";
interface MonitorSettings {
  enabled: boolean;
  intervalSeconds: number;
}
export function readMonitorSettings(): MonitorSettings {
  const value = readJsonSetting(RESOURCE_MONITOR_KEY) as Partial<MonitorSettings> | null;
  const seconds = value?.intervalSeconds;
  return {
    enabled: typeof value?.enabled === "boolean" ? value.enabled : true,
    intervalSeconds:
      typeof seconds === "number" && Number.isInteger(seconds) && seconds >= 1 && seconds <= 30
        ? seconds
        : 2,
  };
}
/** Returns whether the value reached storage; memory-only applies otherwise. */
export function saveMonitorSettings(value: MonitorSettings): boolean {
  return saveSetting(RESOURCE_MONITOR_KEY, value);
}
