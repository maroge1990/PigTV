// The DOM as this app uses it. The page finds its elements with getElementById, querySelector and event.target, which tsc
// types as a plain element or target; casting each of the several hundred would be noise. So the members those
// elements really have are allowed on them, untyped. Any other name is still an error.
// What querySelector gives is nearly always an HTML element: dataset, focus, tabIndex and style, with their own types.
interface Element extends HTMLOrSVGElement, ElementCSSInlineStyle {}
interface Element {
    checked: any;
    click: any;
    disabled: any;
    offsetLeft: any;
    offsetParent: any;
    offsetWidth: any;
    setSelectionRange: any;
    title: any;
    value: any;
    webkitRequestFullscreen: any;
}
interface HTMLElement {
    audioTracks: any;
    canPlayType: any;
    controls: any;
    currentSrc: any;
    currentTime: any;
    error: any;
    load: any;
    muted: any;
    pause: any;
    paused: any;
    placeholder: any;
    play: any;
    readyState: any;
    requestPictureInPicture: any;
    reset: any;
    seekable: any;
    seeking: any;
    src: any;
    textTracks: any;
    videoHeight: any;
    videoWidth: any;
    volume: any;
    webkitEnterFullscreen: any;
    webkitPresentationMode: any;
    webkitSetPresentationMode: any;
}
interface EventTarget {
    checked: any;
    classList: any;
    closest: any;
    getAttribute: any;
    matches: any;
    tagName: any;
    value: any;
}
interface Node {
    contains(other: EventTarget | null): boolean;
}
interface Event {
    key?: any;
    detail?: any;
}
interface Document {
    webkitExitFullscreen?: any;
    webkitFullscreenElement?: any;
}
