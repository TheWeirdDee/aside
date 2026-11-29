/**
 * The Even Hub bridge behind one serialised queue. Concurrent calls share a
 * Bluetooth link and can drop it, and a single call can hang (PRD 9.1).
 */
import {
  AudioInputSource,
  CreateStartUpPageContainer,
  ListContainerProperty,
  ListItemContainerProperty,
  MenuContainerProperty,
  MenuItemProperty,
  RebuildPageContainer,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
  type EvenAppBridge,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk';
import { SCREEN } from '@aside/shared';
import type { Page, TextBlock } from './pages.ts';

const CALL_TIMEOUT = 4_000;

export interface Glasses {
  create(page: Page): Promise<boolean>;
  rebuild(page: Page): Promise<boolean>;
  updateText(block: TextBlock): Promise<boolean>;
  microphone(on: boolean): Promise<boolean>;
  exitDialog(): Promise<boolean>;
  read(key: string): Promise<string>;
  write(key: string, value: string): Promise<boolean>;
  listen(handler: (event: EvenHubEvent) => void): () => void;
}

/** Runs calls one at a time; a hung call fails after the timeout. */
export function callQueue(timeoutMs = CALL_TIMEOUT) {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(call: () => Promise<T>): Promise<T> => {
    const run = tail.then(
      () =>
        new Promise<T>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('bridge call timed out')), timeoutMs);
          call().then(
            (value) => {
              clearTimeout(timer);
              resolve(value);
            },
            (error: unknown) => {
              clearTimeout(timer);
              reject(error instanceof Error ? error : new Error(String(error)));
            },
          );
        }),
    );
    tail = run.catch(() => undefined);
    return run;
  };
}

export function containers(page: Page) {
  const textObject = page.texts.map(
    (t) =>
      new TextContainerProperty({
        containerID: t.id,
        containerName: t.name,
        xPosition: 0,
        yPosition: t.y,
        width: SCREEN.width,
        height: t.height,
        paddingLength: t.padding,
        borderWidth: 0,
        textColor: t.color,
        content: t.content,
        isEventCapture: t.capture ? 1 : 0,
      }),
  );
  const listObject = page.list
    ? [
        new ListContainerProperty({
          containerID: page.list.id,
          containerName: page.list.name,
          xPosition: 0,
          yPosition: page.list.y,
          width: SCREEN.width,
          height: page.list.height,
          paddingLength: 0,
          borderWidth: 0,
          isEventCapture: 1,
          itemContainer: new ListItemContainerProperty({
            itemCount: page.list.items.length,
            itemWidth: 0,
            isItemSelectBorderEn: 1,
            itemName: page.list.items,
          }),
        }),
      ]
    : [];
  return {
    containerTotalNum: textObject.length + listObject.length,
    textObject,
    listObject,
    menuObject: new MenuContainerProperty({
      menuItems: page.menu.map((m) => new MenuItemProperty({ itemID: m.id, itemName: m.name })),
    }),
  };
}

export function createGlasses(bridge: EvenAppBridge): Glasses {
  const queue = callQueue();
  return {
    create: (page) =>
      queue(async () => {
        const result = await bridge.createStartUpPageContainer(
          new CreateStartUpPageContainer(containers(page)),
        );
        return result === StartUpPageCreateResult.success;
      }),
    rebuild: (page) =>
      queue(() => bridge.rebuildPageContainer(new RebuildPageContainer(containers(page)))),
    updateText: (block) =>
      queue(() =>
        bridge.textContainerUpgrade(
          new TextContainerUpgrade({
            containerID: block.id,
            containerName: block.name,
            contentOffset: 0,
            contentLength: 0,
            content: block.content,
            textColor: block.color,
          }),
        ),
      ),
    microphone: (on) => queue(() => bridge.audioControl(on, AudioInputSource.Glasses)),
    exitDialog: () => queue(() => bridge.shutDownPageContainer(1)),
    read: (key) => queue(() => bridge.getLocalStorage(key)),
    write: (key, value) => queue(() => bridge.setLocalStorage(key, value)),
    listen: (handler) => bridge.onEvenHubEvent(handler),
  };
}
