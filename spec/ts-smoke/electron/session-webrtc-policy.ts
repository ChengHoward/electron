import { session, type WebRTCIPHandlingPolicy } from 'electron';
import type { WebRTCIPHandlingPolicy as MainPolicy } from 'electron/main';

const policies: (WebRTCIPHandlingPolicy & MainPolicy)[] = [
  'default',
  'default_public_interface_only',
  'default_public_and_private_interfaces',
  'disable_non_proxied_udp'
];
for (const policy of policies) {
  const ses = session.fromPartition(`webrtc-type-check-${policy}`, {
    webRTCIPHandlingPolicy: policy
  });
  session.fromPath(`/absolute/webrtc-type-check-${policy}`, {
    webRTCIPHandlingPolicy: policy
  });
  const configured: WebRTCIPHandlingPolicy | null = ses.getWebRTCIPHandlingPolicy();
  if (configured) {
    const exactPolicy: WebRTCIPHandlingPolicy = configured;
    ses.getWebRTCIPHandlingPolicy();
    void exactPolicy;
  }
}
session.fromPartition('webrtc-no-override');
session.fromPartition('webrtc-undefined', { webRTCIPHandlingPolicy: undefined });

// @ts-expect-error Policy values are a closed union, not arbitrary strings.
session.fromPartition('webrtc-invalid-policy', { webRTCIPHandlingPolicy: 'invalid' });
// @ts-expect-error A policy is a string, never a boolean.
session.fromPath('/absolute/webrtc-invalid-type', { webRTCIPHandlingPolicy: true });
// @ts-expect-error The Session getter is nullable when no override was supplied.
const requiredPolicy: WebRTCIPHandlingPolicy = session.defaultSession.getWebRTCIPHandlingPolicy();
// @ts-expect-error Session defaults cannot be changed after creation.
session.defaultSession.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');

export { policies, requiredPolicy };
