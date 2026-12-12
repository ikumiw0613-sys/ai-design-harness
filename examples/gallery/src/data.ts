export type Work = {
  id: string;
  title: string;
  creator: string;
  description: string;
  category: string;
  tags: string[];
  image: string;
};

const image = (name: string) => `${import.meta.env.BASE_URL}artworks/${name}.svg`;

export const works: Work[] = [
  { id: "01", title: "Quiet Shapes", creator: "Mika Sato", description: "A study of balance, space, and the small details that make a room feel like home.", category: "Illustration", tags: ["Minimal", "Editorial"], image: image("quiet-shapes") },
  { id: "02", title: "Field Notes", creator: "Noah Bell", description: "An identity for a journal about the places we find along the way.", category: "Branding", tags: ["Identity", "Print"], image: image("field-notes") },
  { id: "03", title: "Blue Hour", creator: "Amara Lee", description: "A collection of simple forms inspired by the changing light at dusk.", category: "Photography", tags: ["Nature", "Color"], image: image("blue-hour") },
  { id: "04", title: "Common Ground", creator: "Theo Park", description: "A visual language for a neighborhood gathering place built around good food.", category: "Branding", tags: ["Identity", "Community"], image: image("common-ground") },
  { id: "05", title: "Soft Landing", creator: "Riley Chen", description: "An exploration of color and movement in a set of playful paper compositions.", category: "Illustration", tags: ["Color", "Playful"], image: image("soft-landing") },
  { id: "06", title: "The Slow Edit", creator: "Lena Ortiz", description: "A magazine layout that makes room for thoughtful stories and quiet moments.", category: "Editorial", tags: ["Editorial", "Print"], image: image("slow-edit") },
  { id: "07", title: "After the Rain", creator: "Jules Martin", description: "A small series of observations from a familiar walk after the rain.", category: "Photography", tags: ["Nature", "Minimal"], image: image("after-rain") },
  { id: "08", title: "Form & Function", creator: "Sana Okafor", description: "A digital concept exploring a more considered way to discover useful objects.", category: "Digital", tags: ["Digital", "Minimal"], image: image("form-function") },
  { id: "09", title: "Sunday Market", creator: "Eli Rivera", description: "A cheerful set of illustrations celebrating the rhythms of a local market.", category: "Illustration", tags: ["Community", "Playful"], image: image("sunday-market") },
  { id: "10", title: "Between Lines", creator: "Ada Wells", description: "An editorial experiment with type, paper, and the space between ideas.", category: "Editorial", tags: ["Editorial", "Print"], image: image("between-lines") },
  { id: "11", title: "Open Air", creator: "Finn Brooks", description: "A lightweight visual identity for an imaginary outdoor creative workshop.", category: "Branding", tags: ["Identity", "Nature"], image: image("open-air") },
  { id: "12", title: "Small Hours", creator: "Iris Cole", description: "A digital reading space designed for a little more focus and a little less noise.", category: "Digital", tags: ["Digital", "Color"], image: image("small-hours") },
];

export const tags = [...new Set(works.flatMap((work) => work.tags))].sort();
