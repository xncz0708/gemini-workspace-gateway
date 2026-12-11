import { expandTilde } from "./platform/paths.js";

export function expandHomePath(inputPath: string): string {
  return expandTilde(inputPath.trim());
}
