export type SeededDeliveryRegionDef = Readonly<{
  slug: string;
  name: string;
  city: string;
  province: "Gauteng" | "Western Cape" | "KwaZulu-Natal";
  baseFee: number;
  active: boolean;
  pricingEnabled: boolean;
  coverageMode: "RADIUS";
  centerLat: number;
  centerLng: number;
  coverageRadiusKm: number;
  maxDistanceKm: number;
}>;

export const SEEDED_DELIVERY_REGIONS: readonly SeededDeliveryRegionDef[] = Object.freeze([
  {
    slug: "johannesburg-metro",
    name: "Johannesburg Metro",
    city: "Johannesburg",
    province: "Gauteng",
    baseFee: 45.0,
    active: true,
    pricingEnabled: true,
    coverageMode: "RADIUS",
    centerLat: -26.2041,
    centerLng: 28.0473,
    coverageRadiusKm: 55,
    maxDistanceKm: 120,
  },
  {
    slug: "pretoria-metro",
    name: "Pretoria Metro",
    city: "Pretoria",
    province: "Gauteng",
    baseFee: 45.0,
    active: true,
    pricingEnabled: true,
    coverageMode: "RADIUS",
    centerLat: -25.7479,
    centerLng: 28.2293,
    coverageRadiusKm: 55,
    maxDistanceKm: 120,
  },
  {
    slug: "sandton-rosebank",
    name: "Sandton and Rosebank Central",
    city: "Johannesburg",
    province: "Gauteng",
    baseFee: 40.0,
    active: true,
    pricingEnabled: true,
    coverageMode: "RADIUS",
    centerLat: -26.1076,
    centerLng: 28.0567,
    coverageRadiusKm: 35,
    maxDistanceKm: 100,
  },
  {
    slug: "midrand-centurion",
    name: "Midrand and Centurion Corridor",
    city: "Midrand",
    province: "Gauteng",
    baseFee: 42.0,
    active: true,
    pricingEnabled: true,
    coverageMode: "RADIUS",
    centerLat: -25.9895,
    centerLng: 28.1284,
    coverageRadiusKm: 35,
    maxDistanceKm: 100,
  },
  {
    slug: "braamfontein-cbd",
    name: "Braamfontein and Inner City",
    city: "Johannesburg",
    province: "Gauteng",
    baseFee: 35.0,
    active: true,
    pricingEnabled: true,
    coverageMode: "RADIUS",
    centerLat: -26.1929,
    centerLng: 28.0305,
    coverageRadiusKm: 25,
    maxDistanceKm: 80,
  },
  {
    slug: "fourways-north",
    name: "Fourways and Northern Suburbs",
    city: "Johannesburg",
    province: "Gauteng",
    baseFee: 45.0,
    active: true,
    pricingEnabled: true,
    coverageMode: "RADIUS",
    centerLat: -26.0268,
    centerLng: 28.0124,
    coverageRadiusKm: 30,
    maxDistanceKm: 90,
  },
  {
    slug: "cape-town-metro",
    name: "Cape Town Metro",
    city: "Cape Town",
    province: "Western Cape",
    baseFee: 50.0,
    active: true,
    pricingEnabled: true,
    coverageMode: "RADIUS",
    centerLat: -33.9249,
    centerLng: 18.4241,
    coverageRadiusKm: 50,
    maxDistanceKm: 100,
  },
  {
    slug: "durban-metro",
    name: "Durban Metro",
    city: "Durban",
    province: "KwaZulu-Natal",
    baseFee: 50.0,
    active: true,
    pricingEnabled: true,
    coverageMode: "RADIUS",
    centerLat: -29.8587,
    centerLng: 31.0218,
    coverageRadiusKm: 45,
    maxDistanceKm: 100,
  },
]);
