import type {IArrayDidChange, IMapDidChange, IObjectDidChange} from 'mobx';
import {
  action,
  get,
  isObservableArray,
  isObservableObject,
  remove,
  set,
  toJS,
} from 'mobx';
import type {IDisposer} from 'mobx-utils';
import {deepObserve} from 'mobx-utils';
import type {ModelSchema} from 'serializr';
import {deserialize, serialize, update} from 'serializr';

import {
  AppStore,
  CloudApiState,
  CloudToolsConfig,
  DeviceStore,
  HydrationInfo,
  MixstatusStore,
  PlayedTrack,
  SaveHistoryConfig,
} from '.';

type ValueChange = Omit<
  IObjectDidChange | IArrayDidChange | IMapDidChange,
  'object' | 'oldValue'
>;

export interface SerializedChange {
  /**
   * The path to the object within the store that has changed. Separated by `/`.
   * Numeric map keys are string which is a limitation of mobx-utils/deepObserve
   * (see getPathAt for the workaround).
   */
  path: string;
  /**
   * The specific change that must be applied
   */
  change: ValueChange;

  serializerModel?: string;
}

/**
 * Serializr allows us to easily serialize and deserialize our _entire_ store,
 * however serializing change subsets is more difficult since serialization
 * definitions don't necessarily communicate additions to things like maps.
 *
 * We work around this by tracking specific serializable classes to give our
 * diffing serializer the information it needs to understand what it's applying
 * the serialized change to.
 */
const serializableClasses = [
  AppStore,
  CloudApiState,
  SaveHistoryConfig,
  CloudToolsConfig,
  DeviceStore,
  HydrationInfo,
  MixstatusStore,
  PlayedTrack,
];

const serializerModelMap = serializableClasses.reduce(
  (acc, klass) => acc.set(klass.name, klass),
  new Map<string, (typeof serializableClasses)[number]>(),
);

function getAtPath(obj: any, path: string) {
  if (path === '') {
    return obj;
  }

  const splitPath = path.split('/');
  let target = obj;

  while (splitPath.length > 0) {
    const segment = splitPath.shift()!;

    // We lose some type information when computing the deep observation path
    // of the store. If we get a number lets just assume it needs to be
    // coerced. This may need to be revisited.
    target = get(
      target,
      Number.isNaN(Number(segment)) === false ? Number(segment) : segment,
    );
  }

  return target;
}

function applyArrayChange(
  target: unknown[],
  change: IArrayDidChange,
  getNewValue: (value?: any) => any,
) {
  if (change.type === 'update') {
    set(change.index, getNewValue());
    return true;
  }
  if (change.type === 'splice') {
    target.splice(change.index, change.removedCount, ...change.added.map(getNewValue));
    return true;
  }

  return false;
}

function applyObjectSchemaChange(target: unknown, change: IObjectDidChange) {
  const constructor = target?.constructor as
    | {serializeInfo?: ModelSchema<unknown>}
    | undefined;
  const schema = constructor?.serializeInfo;
  if (
    !schema ||
    !isObservableObject(target) ||
    (change.type !== 'add' && change.type !== 'update') ||
    change.newValue === null ||
    change.newValue === undefined
  ) {
    return false;
  }

  // oxlint-disable-next-line no-empty-function
  update(schema, target, {[change.name]: change.newValue}, () => {});
  return true;
}

/**
 * Apply serialized change objects to a store
 */
export const applyChanges = action(
  (obj: any, {path, change, serializerModel}: SerializedChange) => {
    const target = getAtPath(obj, path);

    if (target === undefined) {
      // TODO: Race. Remove this and sometimes things happen
      return;
    }

    const model = serializerModelMap.get(serializerModel ?? '');

    // deserialization of our change object is a bit of a dance, we keep that
    // dance here
    const getNewValue = (override?: any) => {
      const update = change as any;
      const newValue = override ?? update.newValue;

      // First attempt to use the specified serializer model if it maps to a
      // serializableClass
      if (model !== undefined) {
        return deserialize(model as any, newValue);
      }

      // No deserializer found, assume it is a plain object
      return newValue;
    };

    // A bit of a TS hack, cast each expected change type
    const objChange = change as IObjectDidChange;
    const mapChange = change as IMapDidChange;
    const arrChange = change as IArrayDidChange;

    if (!model && applyObjectSchemaChange(target, objChange)) {
      return;
    }

    if (isObservableArray(target) && applyArrayChange(target, arrChange, getNewValue)) {
      return;
    }

    if (objChange.type === 'add' || objChange.type === 'update') {
      set(target, objChange.name, getNewValue());
      return;
    }
    if (objChange.type === 'remove' || mapChange.type === 'delete') {
      remove(target, objChange.name as string);
    }
  },
);

interface ObserverStoreOpts {
  /**
   * The target observable to observer. If not specified the entire store will be
   * observed.
   */
  target: any;
  /**
   * A handler to initially register
   */
  handler?: changeHandler;
}

type changeHandler = (change: SerializedChange) => void;

/**
 * Function used to register to receive serialized updated from an observer
 */
export type RegisterHandler = (key: string, receiver: changeHandler) => IDisposer;

function getValueSerializer(
  target: unknown,
  path: string,
  valueClass: {serializeInfo?: unknown} | undefined,
  property: PropertyKey | undefined,
): (value: unknown) => unknown {
  const parentClass = getAtPath(target, path)?.constructor;
  return valueClass?.serializeInfo
    ? serialize
    : (parentClass?.serializeInfo?.props?.[property as PropertyKey]?.serializer ?? toJS);
}

/**
 * Start observing the store (or some part of it) for changes.
 *
 * Returns a 2 element tuple. The first is used to register handlers to receive
 * serialized changes to the store. The second is used to dispose of the observer.
 */
export const observeStore = ({
  target,
  handler,
}: ObserverStoreOpts): [RegisterHandler, IDisposer] => {
  // Maintains a list of handlers that will be called in response to a serialized
  // change in the store.
  const handlers = new Map<string, changeHandler>();

  if (handler) {
    handlers.set('root', handler);
  }

  const dispose = deepObserve(target, (change, changePath) => {
    const anyChange = {...change} as {[k: string]: any};

    const path = changePath;

    // Avoid including the full object and oldValue in the change we're going
    // to send over IPC. We're not going to serialize these.
    delete anyChange.object;
    delete anyChange.oldValue;

    const serializedChange: SerializedChange = {change: anyChange as ValueChange, path};

    // New values will require serialization. We'll take advantage of the
    // serialization definitions that have been placed onto our store
    // objects to do the serialization. The same will be done for
    // deserialization.
    if (Object.hasOwn(anyChange, 'newValue')) {
      // mark the direct serializer class name for the value if we can
      serializedChange.serializerModel = anyChange.newValue?.constructor?.name;

      const serializer = getValueSerializer(
        target,
        path,
        anyChange.newValue?.constructor,
        anyChange.name,
      );

      anyChange.newValue = serializer(anyChange.newValue);
    }

    for (const field of ['added', 'removed'] as const) {
      if (!Object.hasOwn(anyChange, field) || anyChange[field].length === 0) {
        continue;
      }

      const valueClass = anyChange[field][0]?.constructor;
      serializedChange.serializerModel = valueClass?.name;

      const serializer = getValueSerializer(target, path, valueClass, anyChange.name);

      anyChange[field] = anyChange[field].map((value: any) => serializer(value));
    }

    handlers.forEach(handler => handler(serializedChange));
  });

  const register: RegisterHandler = (key, handler) => {
    handlers.set(key, handler);
    return () => handlers.delete(key);
  };

  return [register, dispose];
};
