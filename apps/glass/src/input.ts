/** Maps Even Hub events to the few gestures Aside understands (PRD 9.6). */
import { OsEventTypeList, type EvenHubEvent } from '@evenrealities/even_hub_sdk';

export type Input =
  | { type: 'select'; index: number }
  | { type: 'press' }
  | { type: 'double' }
  | { type: 'hold' }
  | { type: 'release' }
  | { type: 'menu'; id: number }
  | { type: 'foreground' }
  | { type: 'background' }
  | { type: 'exit' }
  | { type: 'audio'; pcm: Uint8Array };

export function toInput(event: EvenHubEvent): Input | null {
  if (event.audioEvent) return { type: 'audio', pcm: event.audioEvent.audioPcm };
  if (event.menuItemClickEvent) {
    const id = event.menuItemClickEvent.itemID;
    return id ? { type: 'menu', id } : null;
  }
  if (event.listEvent) {
    // Zero values are omitted on the wire: a missing index means the first row.
    const type = event.listEvent.eventType ?? OsEventTypeList.CLICK_EVENT;
    if (type === OsEventTypeList.CLICK_EVENT) {
      return { type: 'select', index: event.listEvent.currentSelectItemIndex ?? 0 };
    }
    return type === OsEventTypeList.DOUBLE_CLICK_EVENT ? { type: 'double' } : null;
  }
  const source = event.sysEvent ?? event.textEvent;
  if (!source) return null;
  switch (source.eventType ?? OsEventTypeList.CLICK_EVENT) {
    case OsEventTypeList.CLICK_EVENT:
      return { type: 'press' };
    case OsEventTypeList.DOUBLE_CLICK_EVENT:
      return { type: 'double' };
    case OsEventTypeList.LONG_PRESS_EVENT:
      return { type: 'hold' };
    case OsEventTypeList.LONG_PRESS_RELEASE_EVENT:
      return { type: 'release' };
    case OsEventTypeList.FOREGROUND_ENTER_EVENT:
      return { type: 'foreground' };
    case OsEventTypeList.FOREGROUND_EXIT_EVENT:
      return { type: 'background' };
    case OsEventTypeList.ABNORMAL_EXIT_EVENT:
    case OsEventTypeList.SYSTEM_EXIT_EVENT:
      return { type: 'exit' };
    // Swipes move the list in firmware; motion reports are not used.
    default:
      return null;
  }
}
