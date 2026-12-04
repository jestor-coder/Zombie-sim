DROP HIGH-RESOLUTION .GLB MODELS RIGHT HERE (NO BASE64 NEEDED!)

Because this is now a multi-file modular web app, Three.js loads .glb files
directly over HTTP/GitHub Pages on demand — no giant single-HTML bloat.

Supported filenames (edit paths anytime in src/config.js -> MODELS):
  Zombies:   zombie_shambler.glb, zombie_crawler.glb, zombie_brute.glb, zombie_fast.glb
  Weapons:   weapon_rifle.glb
  Vehicles:  car_sedan.glb, car_hatchback.glb, car_taxi.glb, car_pickup.glb
  Props:     prop_dumpster.glb, prop_trashcan.glb, prop_barrier.glb, prop_bench.glb,
             prop_streetlamp.glb, prop_watertank.glb, prop_fence.glb
  Trees:     tree_round.glb, tree_pine.glb
  Buildings: building_grocery.glb, building_hotel.glb, building_pharmacy.glb,
             building_hardware.glb, building_gas.glb, building_house1.glb, building_house2.glb

Want HIGH-RES 3D SURVIVOR CHARACTERS instead of Jelly Blobs?
  1. Drop survivor1.glb, survivor2.glb, survivor3.glb into this models/ folder.
  2. Open src/config.js, set USE_BLOB_SURVIVORS = false, and set:
       survivor1: 'models/survivor1.glb',
       survivor2: 'models/survivor2.glb',
       survivor3: 'models/survivor3.glb',
