/** A screen's size in points (dp on Android). */
export type MulatorScreenSize = Readonly<{ width: number; height: number }>;

/**
 * What a runtime has learned about one phone while it drives it: the screen's size in points, which
 * places a snapshot's elements on the screen and changes with a rotation.
 */
export class MulatorPhoneState {
  /** Read once from Mulator's `devices` tool, then from each rotation's answer. */
  screen: MulatorScreenSize | undefined;
}
