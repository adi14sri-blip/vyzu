import { ReduceMotion, Easing, type WithSpringConfig } from "react-native-reanimated";

export const MotionSystem = {
  spring: {
    gentle: {
      damping: 18,
      stiffness: 150,
      mass: 0.8,
      reduceMotion: ReduceMotion.System
    } satisfies WithSpringConfig,
    bouncy: {
      damping: 12,
      stiffness: 190,
      mass: 0.7,
      reduceMotion: ReduceMotion.System
    } satisfies WithSpringConfig
  },
  timing: {
    fast: { duration: 180, easing: Easing.out(Easing.cubic), reduceMotion: ReduceMotion.System },
    entrance: { duration: 460, easing: Easing.bezier(0.33, 1, 0.68, 1), reduceMotion: ReduceMotion.System }
  }
} as const;
