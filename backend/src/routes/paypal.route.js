import { Router } from "express";
import { auth } from "../middlewares/auth.middleware.js";
import { createPaypalOrderCtrl, capturePaypalOrderCtrl } from "../controllers/paypalPayment.controller.js";

const paypalRouter = Router();

paypalRouter.use(auth);
paypalRouter.post("/create-order", createPaypalOrderCtrl);
paypalRouter.post("/capture-order", capturePaypalOrderCtrl);

export default paypalRouter;
