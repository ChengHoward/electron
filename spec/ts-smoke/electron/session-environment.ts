import { session, type SessionEnvironment } from 'electron';
import type { SessionEnvironment as MainEnvironment } from 'electron/main';

const environment: SessionEnvironment & MainEnvironment = {
  locale: 'en-US',
  languages: ['en-US', 'en'],
  timezoneId: 'America/New_York'
};
const configured = session.fromPartition('type-check', { environment });
session.fromPath('/absolute/type-check', { environment });
const snapshot: SessionEnvironment | null = configured.getEnvironment();
if (snapshot) snapshot.languages.push('fr');

// @ts-expect-error All environment fields are required.
session.fromPartition('missing-timezone', { environment: { locale: 'en-US', languages: ['en-US'] } });
// @ts-expect-error languages is an array, not an HTTP Accept-Language value.
session.fromPartition('invalid-languages', { environment: { ...environment, languages: 'en-US,en;q=0.9' } });

export { environment, snapshot };
