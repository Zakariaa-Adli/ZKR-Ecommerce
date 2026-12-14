export type ZkrDepartment = {
  id: string;
  name: string;
  subtitle: string;
  image: string;
  matchSlugs: string[];
};

export const zkrDepartments: ZkrDepartment[] = [
  {
    id: 'zkr-tech',
    name: 'ZKR Tech',
    subtitle: 'Laptops, flagship phones, keyboards, and workspace hardware',
    image: '/products/macbook.jpg',
    matchSlugs: ['electronics', 'tech', 'computers', 'laptops', 'smartphones'],
  },
  {
    id: 'zkr-audio',
    name: 'ZKR Audio',
    subtitle: 'Noise-canceling headphones, wireless earbuds, and speakers',
    image: '/products/sony-wh1000xm5.jpg',
    matchSlugs: ['audio', 'headphones', 'speakers'],
  },
  {
    id: 'zkr-wearables',
    name: 'ZKR Wearables',
    subtitle: 'Connected smartwatches and classic steel timepieces',
    image: '/products/Smartwatch.jpg',
    matchSlugs: ['wearables', 'watches', 'smartwatches'],
  },
  {
    id: 'zkr-home',
    name: 'ZKR Home',
    subtitle: 'Task lighting, ergonomic seating, and desk essentials',
    image: '/products/Desk Lamp.jpg',
    matchSlugs: ['home', 'furniture', 'lighting'],
  },
  {
    id: 'zkr-lifestyle',
    name: 'ZKR Lifestyle',
    subtitle: 'Commuter packs, leather carry goods, and apparel',
    image: '/products/Backpack.jpg',
    matchSlugs: ['lifestyle', 'bags', 'travel', 'fashion', 'footwear', 'sports'],
  },
  {
    id: 'zkr-beauty',
    name: 'ZKR Beauty',
    subtitle: 'Daily skincare formulations and personal-care essentials',
    image: '/products/Face Cream.jpg',
    matchSlugs: ['beauty', 'skincare', 'personal-care'],
  },
  {
    id: 'zkr-gaming',
    name: 'ZKR Gaming',
    subtitle: 'Precision controllers and desktop play peripherals',
    image: '/products/Black Sony PS4 Game Controller.jpg',
    matchSlugs: ['gaming', 'controllers'],
  },
  {
    id: 'zkr-accessories',
    name: 'ZKR Accessories',
    subtitle: 'Eyewear, slim leather wallets, and everyday carry',
    image: '/products/Wallet.jpg',
    matchSlugs: ['accessories', 'eyewear', 'wallets'],
  },
];

export function matchDepartmentForCategory(slug: string): ZkrDepartment | undefined {
  const normalized = slug.toLowerCase();
  return zkrDepartments.find((dept) =>
    dept.matchSlugs.some((s) => normalized === s || normalized.includes(s))
  );
}
