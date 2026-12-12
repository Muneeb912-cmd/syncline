// The one Redux type the binding names. Redux is not installed in this repo (ADR 0015), so this
// stands in for it when we build. It is not published: apps get the real type from their own
// Redux. compat/redux/ checks the binding against real Redux 4 and 5.
declare module 'redux' {
  export interface Middleware<DispatchExt = {}, S = any> {
    (api: { dispatch: (action: any) => any; getState(): S }): (next: (action: any) => any) => (action: any) => any;
  }
}
