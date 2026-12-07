# v2 assets

CC0 packs used by the Layer 1 world. Models are GLB, or glTF with embedded buffers (Quaternius). Kenney city / car / road / survival / industrial / graveyard GLBs load `Textures/colormap.png` from a path next to the `.glb` — keep that folder in place. Nature and furniture have textures embedded in the GLB.

Total on disk: **60 MB**. 967 models (903 Kenney GLB + 64 Quaternius glTF). No file is over 50 MB. Safe for GitHub Pages (warn at 150 MB).

Licence: **CC0 1.0** for every pack (Kenney.nl and Quaternius). Credit is voluntary; we still credit both in the game credits. Each pack folder has one `License.txt`.

Source filenames below are the real files in this tree. There is **no medkit / first-aid model** in any of these packs. Guns are only in the Quaternius weapons folder.

---

## Kenney

### `kenney/suburban/` — City Kit Suburban (2.0) — 40 GLB

Houses: `building-type-a.glb` … `building-type-u.glb` (21 variants).  
Fences: `fence.glb`, `fence-low.glb`, `fence-1x2.glb` … `fence-3x3.glb`.  
Also: `driveway-long.glb`, `driveway-short.glb`, `path-long.glb`, `path-short.glb`, `path-stones-*.glb`, `planter.glb`, `tree-large.glb`, `tree-small.glb`.  
Textures: `Textures/colormap.png`, plus optional `variation-a.png` / `variation-b.png` / `variation-c.png`.

### `kenney/commercial/` — City Kit Commercial (2.1) — 41 GLB

Shops / town buildings: `building-a.glb` … `building-n.glb`.  
Tall: `building-skyscraper-a.glb` … `building-skyscraper-e.glb`.  
Low-detail stand-ins: `low-detail-building-*.glb`, `low-detail-building-wide-*.glb`.  
Details: `detail-awning.glb`, `detail-awning-wide.glb`, `detail-overhang.glb`, `detail-overhang-wide.glb`, `detail-parasol-a.glb`, `detail-parasol-b.glb`.  
**No file is named hospital, pharmacy, police, or grocery** — pick a `building-*.glb` and label it in map data.  
Textures: `Textures/colormap.png`, `variation-a.png`, `variation-b.png`.

### `kenney/roads/` — City Kit Roads (2.2) — 95 GLB

Straight / bend / curve / intersection / crossroad / roundabout / split / end / bridge / slant, many with `-barrier` or `-sidewalk` variants.  
Driveways: `road-driveway-single.glb`, `road-driveway-double.glb`.  
Lamps: `light-curved.glb`, `light-square.glb` (+ cross / double).  
Signs / lights: `road-sign-stop.glb`, `road-sign-street.glb`, `traffic-light.glb` and `traffic-light-object-*.glb`.  
Props: `construction-cone.glb`, `construction-fence.glb`, `dumpster.glb`, `electricity-pole.glb`.  
Textures: `Textures/colormap.png`, `variation-a.png`.

### `kenney/cars/` — Car Kit (3.1) — 50 GLB

Vehicles: `sedan.glb`, `sedan-sports.glb`, `suv.glb`, `suv-luxury.glb`, `hatchback-sports.glb`, `police.glb`, `taxi.glb`, `ambulance.glb`, `firetruck.glb`, `van.glb`, `delivery.glb`, `delivery-flat.glb`, `truck.glb`, `truck-flat.glb`, `garbage-truck.glb`, `tractor.glb`, `tractor-police.glb`, `tractor-shovel.glb`, `race.glb`, `race-future.glb`, `kart-oobi.glb` (and oodi / ooli / oopi / oozi).  
Wheels and debris also included.  
Textures: `Textures/colormap.png`.

### `kenney/nature/` — Nature Kit (2.1) — 329 GLB (textures embedded)

Trees: `tree_oak.glb`, `tree_oak_dark.glb`, `tree_oak_fall.glb`, `tree_pineTallA.glb` … `tree_pineTallD_detailed.glb`, `tree_pineDefaultA.glb`, `tree_palmTall.glb`, `tree_simple.glb`, `tree_tall.glb`, `tree_fat.glb`, plus dark/fall variants.  
Fences: `fence_simple.glb`, `fence_simpleHigh.glb`, `fence_simpleLow.glb`, `fence_gate.glb`, `fence_planks.glb`, `fence_corner.glb`, `fence_bend.glb`.  
Bushes / plants: `plant_bush.glb`, `plant_bushLarge.glb`, `plant_bushSmall.glb`, `flower_*.glb`.  
Also rocks, logs, cliffs, bridges, ground patches. No separate `Textures/` folder.

### `kenney/survival/` — Survival Kit (2.0) — 80 GLB

**No medkit / first-aid / gun / flashlight / flare / backpack / bandage model.**  
Useful props: `bottle.glb`, `bottle-large.glb`, `chest.glb`, `box.glb`, `box-open.glb`, `barrel.glb`, `tent.glb`, `bedroll.glb`, `campfire-pit.glb`, `workbench.glb`.  
Tools: `tool-axe.glb`, `tool-axe-upgraded.glb`, `tool-hammer.glb`, `tool-pickaxe.glb`, `tool-shovel.glb`, `tool-hoe.glb`.  
Building: `fence.glb`, `fence-doorway.glb`, `fence-fortified.glb`, `structure.glb`, `structure-metal.glb`, `structure-metal-doorway.glb`, `resource-wood.glb`, `resource-planks.glb`, `resource-stone.glb`.  
Trees: `tree.glb`, `tree-tall.glb`, `tree-autumn.glb`, `tree-log.glb`.  
Textures: `Textures/colormap.png`, `variation-a.png`.

### `kenney/furniture/` — Furniture Kit (2.0) — 140 GLB (textures embedded) — REQUIRED for interiors

Beds: `bedSingle.glb`, `bedDouble.glb`, `bedBunk.glb`.  
Sofas / chairs: `loungeSofa.glb`, `loungeSofaLong.glb`, `loungeSofaCorner.glb`, `loungeChair.glb`, `chair.glb`, `chairDesk.glb`.  
Fridge: `kitchenFridge.glb`, `kitchenFridgeLarge.glb`, `kitchenFridgeSmall.glb`, `kitchenFridgeBuiltIn.glb`.  
Shelves / storage: `bookcaseOpen.glb`, `bookcaseClosed.glb`, `bookcaseClosedDoors.glb`, `kitchenCabinet.glb`, `kitchenCabinetDrawer.glb`, `cabinetBed.glb`, `cabinetBedDrawer.glb`, `cabinetTelevision.glb`. **No model named locker** — use a cabinet or closed bookcase.  
Other: `desk.glb`, `table.glb`, `tableCoffee.glb`, `kitchenSink.glb`, `kitchenStove.glb`, `toilet.glb`, `bathtub.glb`, `shower.glb`, `televisionModern.glb`, `lampRoundFloor.glb`, `cardboardBoxClosed.glb`, `cardboardBoxOpen.glb`, `doorwayOpen.glb`, `wallDoorway.glb`, `wallWindow.glb`.

### `kenney/industrial/` — City Kit Industrial (2.0) — 37 GLB

Warehouse / factory: `building-a.glb` … `building-t.glb`.  
Yard: `shipping-container-a.glb` / `b` / `c`, `water-tower.glb`, `chimney-*.glb`, `detail-tank.glb`, `detail-tank-large.glb`, `solar-panel-*.glb`, `windmill.glb`.  
Textures: `Textures/colormap.png`, `variation-a.png` / `b` / `c`.

### `kenney/graveyard/` — Graveyard Kit (5.0) — 91 GLB

**No file named church or chapel.** Closest buildings: `crypt.glb`, `crypt-large.glb`, `crypt-a.glb`, `crypt-b.glb`, `crypt-small.glb` (plus door/roof parts).  
Fences / walls: `iron-fence.glb`, `iron-fence-border-gate.glb`, `fence.glb`, `fence-gate.glb`, `brick-wall.glb`, `stone-wall.glb`.  
Graves: `gravestone-cross.glb`, `gravestone-round.glb`, `grave.glb`, `coffin.glb`.  
Props: `lightpost-single.glb`, `pine.glb`, `character-zombie.glb` (static, not a rig).  
Textures: `Textures/colormap.png`.

### `kenney/characters/` — Animated Characters Survivors (1.1) — **0 GLB**

This pack ships **FBX only**, so nothing was copied except `License.txt` and the skin PNGs:

- `Skins/survivorFemaleA.png`
- `Skins/survivorMaleB.png`
- `Skins/zombieA.png`
- `Skins/zombieC.png`

The skipped FBX (not in the repo): `Model/characterMedium.fbx`, `Animations/idle.fbx`, `Animations/jump.fbx`, `Animations/run.fbx`.  
**Kenney animation names (from those FBX files):** `idle`, `jump`, `run`.  
For playable people and zombies in v2, use the Quaternius characters below (they already have glTF + animations). Convert the Kenney FBX later if you want those skins on the Kenney mesh.

---

## Quaternius

### `quaternius/zombie-kit/` — Zombie Apocalypse Kit (March 2024) — 64 glTF

Buffers and images are embedded in each `.gltf` (no sidecar `.bin` or texture files). The pack `License.txt` is CC0 1.0; its title line still says “Ultimate Platformer Pack” (Quaternius reuses that licence file).

#### Characters (14) — use these for survivors and zombies

Survivors: `Characters_Lis.gltf`, `Characters_Matt.gltf`, `Characters_Sam.gltf`, `Characters_Shaun.gltf`, plus `*_SingleWeapon.gltf` variants of each.  
Dogs: `Characters_GermanShepherd.gltf`, `Characters_Pug.gltf`.  
Zombies: `Zombie_Basic.gltf`, `Zombie_Chubby.gltf`, `Zombie_Ribcage.gltf`, `Zombie_Arm.gltf`.

**Survivor animation names** (Lis / Matt / Sam / Shaun, and their SingleWeapon variants):  
`Death`, `Duck`, `HitReact`, `Idle`, `Idle_Gun`, `Jump`, `Jump_Idle`, `Jump_Land`, `No`, `Punch`, `Run`, `Run_Gun`, `Run_Slash`, `Run_Stab`, `Slash`, `Stab`, `Walk`, `Walk_Gun`, `Wave`, `Yes`.

**Zombie_Basic / Zombie_Chubby:**  
`Crawl`, `Death`, `HitReact`, `Idle`, `Idle_Attack`, `Jump`, `Jump_Idle`, `Jump_Land`, `No`, `Punch`, `Run`, `Run_Arms`, `Run_Attack`, `Walk`, `Wave`, `Yes`.  
Zombie_Arm drops `Crawl` / `Idle_Attack` and has the rest of that list.  
Zombie_Ribcage: `Crawl`, `Death`, `HitReact`, `Idle`, `Jump`, `Jump_Idle`, `Jump_Land`, `Run`, `Walk`.

**Dog animation names** (GermanShepherd, Pug):  
`Attack`, `Death`, `Eating`, `HitReact_Left`, `HitReact_Right`, `Idle`, `Idle_2`, `Idle_2_HeadLow`, `Run`, `Run_Jump`, `Walk`.

#### Weapons (10) — guns live here

`Pistol.gltf`, `Shotgun.gltf`, `Rifle.gltf`, `SMG.gltf`, `Axe.gltf`, `Knife.gltf`, `Spear.gltf`, `WoodenBat_Barbed.gltf`, `WoodenBat_Saw.gltf`, `Guitar.gltf`.  
Still **no medkit / first-aid**.

#### Vehicles (6)

`Vehicle_Pickup.gltf`, `Vehicle_Pickup_Armored.gltf`, `Vehicle_Truck.gltf`, `Vehicle_Truck_Armored.gltf`, `Vehicle_Sports.gltf`, `Vehicle_Sports_Armored.gltf`.

#### Environment (34)

Useful props: `Barrel.gltf`, `Chest.gltf`, `Chest_Special.gltf`, `Couch.gltf`, `Container_Green.gltf`, `Container_Red.gltf`, `FireHydrant.gltf`, `StreetLights.gltf`, `TrafficLight_1.gltf`, `TrafficCone_1.gltf`, `WaterTower.gltf`, `TownSign.gltf`, `TrashBag_1.gltf`, `Pallet.gltf`, plus street tiles (`Street_Straight.gltf`, `Street_4Way.gltf`, `Street_T.gltf`, `Street_Turn.gltf`).

---

## Counts

| Folder | Models | Format |
|---|---:|---|
| kenney/suburban | 40 | GLB + colormap |
| kenney/commercial | 41 | GLB + colormap |
| kenney/roads | 95 | GLB + colormap |
| kenney/cars | 50 | GLB + colormap |
| kenney/nature | 329 | GLB (embedded) |
| kenney/survival | 80 | GLB + colormap |
| kenney/furniture | 140 | GLB (embedded) |
| kenney/industrial | 37 | GLB + colormap |
| kenney/graveyard | 91 | GLB + colormap |
| kenney/characters | 0 (4 skin PNGs only) | FBX pack, not copied |
| quaternius/zombie-kit | 64 | glTF (embedded) |
| **Total** | **967** | |

Previews, FBX, OBJ, Blend, DAE, isometric / side PNGs, and duplicate licences were left out of the unpack.
