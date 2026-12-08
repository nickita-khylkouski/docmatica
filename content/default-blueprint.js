/**
 * DocMatica — Built-in Sample Blueprint Preset
 * Users can paste any target draft via the 📄 Blueprint modal or extension popup.
 */
(function (root) {
  'use strict';
  root.DocMaticaDefaults = {
    presets: [
      {
        id: 'sample-migratory-birds',
        name: 'Sample Article — How Migratory Birds Navigate',
        description: 'Demo target blueprint about bird migration for trying DocMatica on a Google Doc.',
        text: "How Migratory Birds Navigate Across Continents\n\nEvery autumn, billions of migratory birds travel thousands of kilometers across oceans and mountain ranges to reach warmer wintering grounds. For decades, researchers assumed birds simply memorized visual landmarks like coastlines and valleys along the route. Modern studies reveal that many species also rely on a built-in magnetic compass located inside their retinas. Specialized light-sensitive proteins called cryptochromes respond to Earth\u2019s magnetic field, allowing a warbler or robin to sense north even under overcast skies.\n\nBeyond magnetism, birds layer multiple backup cues so they stay on course during severe weather. At night, young indigo buntings learn to read the rotation of the stars around Polaris before their first solo flight. During the day, pigeons and shorebirds track the sun\u2019s arc across the sky while using their internal circadian clock to adjust for the time of day.\n\nCoastal wetlands and dark night skies are essential for keeping these ancient flyways intact. Bright city skyscrapers can disorient nocturnal flyers and pull entire flocks off course. Dimming unnecessary lights during peak migration weeks helps millions of birds complete their journey safely each spring and fall.\n"
      }
    ]
  };
})(typeof window !== 'undefined' ? window : globalThis);
