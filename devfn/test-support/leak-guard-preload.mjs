// Node subprocesses that inherit a guarded test's environment can record their own launches.
import { installLaunchRecorder } from "./leak-guard.mjs";

installLaunchRecorder();
