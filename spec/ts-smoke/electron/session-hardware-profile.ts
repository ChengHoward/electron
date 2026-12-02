import { session, type SessionHardwareProfile } from 'electron';
import type { SessionHardwareProfile as MainHardwareProfile } from 'electron/main';

const profile: SessionHardwareProfile & MainHardwareProfile = {
  hardwareConcurrency: 8,
  deviceMemory: 16,
  maxTouchPoints: 0
};
const ses = session.fromPartition('hardware-type-check', { hardwareProfile: profile });
session.fromPath('/absolute/hardware-type-check', { hardwareProfile: profile });
const configured: SessionHardwareProfile | null = ses.getHardwareProfile();
session.fromPartition('hardware-undefined', { hardwareProfile: undefined });
// @ts-expect-error All three reported properties are required.
session.fromPartition('hardware-missing', { hardwareProfile: { hardwareConcurrency: 8, deviceMemory: 8 } });
// @ts-expect-error String coercion is not supported.
session.fromPath('/absolute/hardware-string', { hardwareProfile: { ...profile, deviceMemory: '8' } });
// @ts-expect-error No mutable setter is exposed.
ses.setHardwareProfile(profile);
// @ts-expect-error Unconfigured Sessions return null.
const required: SessionHardwareProfile = session.defaultSession.getHardwareProfile();
export { configured, required };
