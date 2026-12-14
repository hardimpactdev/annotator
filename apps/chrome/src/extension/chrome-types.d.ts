declare namespace chrome {
    namespace runtime {
        interface Port {
            name: string;
            onMessage: {
                addListener(callback: (message: unknown) => void): void;
                removeListener(callback: (message: unknown) => void): void;
            };
            onDisconnect: {
                addListener(callback: () => void): void;
                removeListener(callback: () => void): void;
            };
            postMessage(message: unknown): void;
            disconnect(): void;
        }
        interface MessageSender {
            id?: string;
            tab?: tabs.Tab;
            url?: string;
        }
        const id: string;
        const lastError: { message?: string } | undefined;
        function getManifest(): { version: string; name: string };
        function connectNative(application: string): Port;
        function sendMessage<T = unknown>(message: unknown): Promise<T>;
        const onMessage: {
            addListener(
                callback: (
                    message: unknown,
                    sender: MessageSender,
                    sendResponse: (response?: unknown) => void,
                ) => boolean | void,
            ): void;
        };
        const onInstalled: {
            addListener(callback: (details: { reason: string }) => void): void;
        };
        const onStartup: {
            addListener(callback: () => void): void;
        };
    }

    namespace windows {
        const WINDOW_ID_NONE: number;
        interface Window {
            id?: number;
            focused: boolean;
            incognito: boolean;
            type?: string;
            state?: string;
            left?: number;
            top?: number;
            width?: number;
            height?: number;
        }
        function get(windowId: number): Promise<Window>;
        function getAll(queryOptions?: { windowTypes?: string[] }): Promise<Window[]>;
        function getLastFocused(queryOptions?: { windowTypes?: string[] }): Promise<Window>;
        const onFocusChanged: {
            addListener(callback: (windowId: number) => void): void;
        };
        const onBoundsChanged: {
            addListener(callback: (window: Window) => void): void;
        };
        const onRemoved: {
            addListener(callback: (windowId: number) => void): void;
        };
    }

    namespace tabs {
        interface Tab {
            id?: number;
            windowId: number;
            active: boolean;
            incognito: boolean;
            url?: string;
            title?: string;
            status?: string;
        }
        interface TabChangeInfo {
            status?: string;
            url?: string;
            title?: string;
        }
        function query(queryInfo: { active?: boolean; windowId?: number; lastFocusedWindow?: boolean }): Promise<Tab[]>;
        function get(tabId: number): Promise<Tab>;
        function getZoom(tabId: number): Promise<number>;
        const onActivated: {
            addListener(callback: (activeInfo: { tabId: number; windowId: number }) => void): void;
        };
        const onUpdated: {
            addListener(callback: (tabId: number, changeInfo: TabChangeInfo, tab: Tab) => void): void;
        };
        const onRemoved: {
            addListener(callback: (tabId: number, removeInfo: { windowId: number }) => void): void;
        };
        const onZoomChange: {
            addListener(callback: (zoomChangeInfo: { tabId: number; newZoomFactor: number }) => void): void;
        };
    }

    namespace permissions {
        interface Permissions {
            permissions?: string[];
            origins?: string[];
        }
        function contains(permissions: Permissions): Promise<boolean>;
        function request(permissions: Permissions): Promise<boolean>;
        function remove(permissions: Permissions): Promise<boolean>;
        function getAll(): Promise<Permissions>;
        const onAdded: {
            addListener(callback: (permissions: Permissions) => void): void;
        };
        const onRemoved: {
            addListener(callback: (permissions: Permissions) => void): void;
        };
    }

    namespace scripting {
        interface InjectionResult<T = unknown> {
            frameId: number;
            result?: T;
        }
        function executeScript<Args extends unknown[], Result>(injection: {
            target: { tabId: number; allFrames?: boolean };
            world?: "ISOLATED" | "MAIN";
            func: (...args: Args) => Result;
            args?: Args;
        }): Promise<InjectionResult<Result>[]>;
    }

    namespace storage {
        const local: {
            get<T = Record<string, unknown>>(keys?: string | string[] | null): Promise<T>;
            set(items: Record<string, unknown>): Promise<void>;
            remove(keys: string | string[]): Promise<void>;
        };
    }
}
