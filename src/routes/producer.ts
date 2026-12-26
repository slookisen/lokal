import { Router, Request, Response } from "express";
import { producerAgent } from "../services";

// Read-only. The write routes of the early prototype are removed: producers
// register and edit their profile through the marketplace and owner portal.
const router = Router();

// GET /api/producers/:id — Get producer with inventory
router.get("/:id", (req: Request, res: Response) => {
  try {
    const producerId = req.params.id as string;
    const data = producerAgent.getMyInventory(producerId);
    if (!data.producer) {
      res.status(404).json({ success: false, error: "Produsent ikke funnet" });
      return;
    }
    res.json({ success: true, data });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;
