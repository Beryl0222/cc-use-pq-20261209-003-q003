/**
 * 落位核对的调用别名层：核心实现位于 ./belt.js，这里保留按“placement /
 * scene table”命名的入口，便于不同调用方按同一套纯函数复算实际落位。
 */
export * from "./belt.js";
import { beltPlan, readBelt } from "./belt.js";

export const planPlacements = beltPlan;
export const resolvePlacementPlan = beltPlan;
export const readSceneTable = readBelt;
export const readPlacementTable = readBelt;
