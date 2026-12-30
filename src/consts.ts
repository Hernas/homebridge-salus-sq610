export enum RunningState {
    Off = 0,
    Heat = 1,
    Cool = 2
}
export enum SystemMode {
    Off = 0,
    Auto = 1,
    Cool = 3,
    Heat = 4,
    EmergencyHeating = 5,
}

export enum HoldType {
    StandBy = 7,
    Hold = 2,
    /** Overridden until the next switching point of the schedule, e.g. by setting the temperature in Apple Home. */
    TemporaryHold = 1,
    Auto = 0
}
