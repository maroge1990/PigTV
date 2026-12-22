// The server's answers, from api/openapi.yaml (api/generated/pigtv-api.d.ts), for the named calls in public/js/api.js.
type ApiOperations = import('../../api/generated/pigtv-api').operations;
/** Where the spec does not say what is in an answer (`unknown`, `{}`, lists of those), the answer is `any`. */
type Said<T> = T extends (infer E)[] ? Said<E>[] : keyof T extends never ? any : T;
/** The JSON a successful call answers with, by the operation's name in the spec; `any` where the spec does not say. */
type Answer<O extends keyof ApiOperations> =
    ApiOperations[O] extends { responses: infer R }
        ? R extends { 200: { content: { 'application/json': infer T } } } ? Said<T>
            : R extends { 201: { content: { 'application/json': infer T } } } ? Said<T> : any
        : any;

// Fails the check if the generated types stop arriving (a broken import or alias turns every answer into `any`, which
// no other error would show).
type Typed<T extends false> = T;
type AnswersAreTyped = Typed<0 extends 1 & Answer<'getSettings'> ? true : false>;
