import { attachViewportNavigation, createViewportCamera } from 'strategl';

const camera = createViewportCamera();
attachViewportNavigation(document.createElement('div'), camera).dispose();
// @ts-expect-error The input surface must be an HTML element.
attachViewportNavigation({}, camera);
