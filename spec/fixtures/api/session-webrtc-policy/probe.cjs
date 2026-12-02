// Serialized into a local renderer. No capture permission or remote peer needed.
module.exports = async function gatherLocalStun(port, observationMs) {
  const began = performance.now();
  const states = [];
  const candidateTypes = [];
  const protocols = [];
  const errors = [];
  const pc = new RTCPeerConnection({
    iceServers: [{ urls: 'stun:127.0.0.1:' + port }],
    iceTransportPolicy: 'all',
    iceCandidatePoolSize: 0
  });
  pc.onicegatheringstatechange = () => states.push(pc.iceGatheringState);
  pc.onicecandidate = (event) => {
    if (!event.candidate) return;
    if (event.candidate.type) candidateTypes.push(event.candidate.type);
    if (event.candidate.protocol) protocols.push(event.candidate.protocol);
  };
  pc.onicecandidateerror = (event) => errors.push({ code: event.errorCode });
  try {
    pc.createDataChannel('loopback-local-only');
    await pc.setLocalDescription(await pc.createOffer());
    const descriptionType = pc.localDescription && pc.localDescription.type;
    await new Promise((resolve) => setTimeout(resolve, observationMs));
    return { createdPeerConnection: true, descriptionType, observationMs,
      observedMs: performance.now() - began, gatheringState: pc.iceGatheringState,
      gatheringStates: states, candidateTypes: [...new Set(candidateTypes)],
      candidateProtocols: [...new Set(protocols)], candidateErrors: errors };
  } finally {
    pc.close();
  }
};
