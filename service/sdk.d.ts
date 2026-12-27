// What hub.ts uses of `@pocketjs/service`. Pocket Hub links the module into
// the package when it starts it, so it is no dependency here.
declare module "@pocketjs/service" {
  export interface ServiceContext {
    app: string;
    log(line: string): void;
    data: string;
  }
  export interface Service {
    fetch?(request: Request, from: { applet: string; device: string }): Response | Promise<Response>;
    stop?(): void | Promise<void>;
  }
  export type ServiceFactory = (context: ServiceContext) => Service | Promise<Service>;
  export function serve(service: Service | ServiceFactory): Promise<void>;
}
