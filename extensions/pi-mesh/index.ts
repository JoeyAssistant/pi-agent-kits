/**
 * pi-mesh — peer-to-peer messaging between pi processes on one machine.
 * Entry point. All logic lives in node.ts and the pure modules it wires.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerMesh } from "./node.js";

export default function piMesh(pi: ExtensionAPI): void {
  registerMesh(pi);
}
