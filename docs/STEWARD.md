# Steward: economy help for Dragon Throne

Status: built 2026-12-22, all three switches, in `web/steward.js` (rules) and `web/panel.js` (panel). Modelled on the Royal Steward in Crownvale II, a separate strategy game.

## Purpose
The Steward runs the city so the player can concentrate on fighting. With every switch off, the game plays exactly like the original.

It is a set of rules inside the game, not a chatbot or online AI. It works offline and costs nothing to run.

## What carries over from Crownvale
- A separate switch for each area, with a priority setting. Switching one off stops new decisions at once.
- Your orders win. A unit you command is left alone until you hand it back.
- Targets are automatic unless you fix a number.
- One status line per area says what the Steward is doing and why it is waiting.
- A log of its actions. (Tapping an entry to jump to the place is not built.)
- Idle units are collected again after a quiet period (60 seconds for villagers in Crownvale).

## The three switches
| Switch | What it does | Priorities |
|---|---|---|
| **Economy** | Recruits laborers; assigns them to corn, pigs, timber, iron, food and wine; builds houses, farms, workshops and warehouses; keeps buildings repaired; adjusts tax without letting morale fall | Balanced, Food first, Timber first, Iron first |
| **Affairs** | Chooses research; fills the Administrative, Science, Security and Sacrifice posts from idle heroes; sends disaster relief; performs sacrifices | Prosperity, Warfare |
| **Supply** | Keeps food and wine moving to camps and Supply Wagons so troops in the field stay fed | All camps |

Supply is new. Crownvale has no equivalent, but in this game unfed troops lose strength and eventually their training.

## What stays with the player
- All fighting: movement, attacks, hero powers, formations, sieges.
- Hiring heroes, diplomacy, trading with merchants. The Steward only alerts.
- Training sergeants and building war machines, in the first version. "Keep N archers trained" is a possible later addition.

## Fairness and safety
- It gives the same orders a player can give, at the same cost, using only what the player can see.
- It never spends below the gold, corn and timber reserves that the player can change.
- It is off in the training mission, which waits for specific player actions, and in multiplayer, menus and story scenes.
- Its settings are stored on the device, apart from the saves, so original save files keep their format.

## How it works
- The engine looks between two updates of the game, only at `0x487820`, the one place in the message loop where the game is at rest. It reads the game's memory and calls the game's own order functions.
- The game does not store who gave an order. A player has to select a laborer first, so a change while a laborer is selected, or just after, counts as the player's. That laborer is left alone until idle for 60 seconds. Changes in a farm's or workshop's own panel count too. Laborers set to Manual are never touched. A tax the player sets stays, also after a saved game is loaded.
- Research, an academy upgrade or a sacrifice that the player cancels, and an officer the player dismisses, are left alone for 10 minutes; cancelled recruiting for 5.
- Switching Economy off and on hands every laborer and the tax back to the Steward, including laborers already at work.
- **Economy:** keeps workers on the goods in shortest supply; builds in the order Farm, Workshop, House, National Academy, more farms, Storehouse near far trees; keeps ground free for the Workshop and academy; explores when there is no room; recruits up to 32; stops recruiting while laborers are being killed; tax up to 30%, only while morale stays high.
- **Supply:** fills wagons in the city, sends laborers with food and wine to camps, waits when enemies are within 15 tiles.
- **Affairs:** fills officer posts from idle heroes, researches when there is plenty left over for troops, improves the academy, sends relief, holds the Agriculture sacrifice.
- The one exception to the reserves: with no laborer left at all, it may recruit one, because otherwise the city could never recover.
- If an order ever fails, the Steward switches itself off with a notice that advises saving under a new name.
