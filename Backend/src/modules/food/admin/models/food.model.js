import mongoose from 'mongoose';

const foodVariantSchema = new mongoose.Schema(
    {
        name: { type: String, required: true, trim: true },
        price: { type: Number, required: true, min: 0 },
        otherPrice: { type: Number, min: 0, default: 0 },
        /**
         * Units of THIS variant on hand.
         *
         * A restaurant variant is a portion of one dish -- half and full plate come
         * off the same pot, so counting the dish was right. A grocery variant is a
         * different pack: 500 g and 1 kg are separate things on separate shelves that
         * run out independently, and counting them together oversells whichever one
         * the customer actually wanted.
         *
         * null means this variant is not counted separately and the item-level
         * stockQty governs, which is exactly how every existing product behaves.
         */
        stockQty: { type: Number, default: null, min: 0 },
        /** Per-order cap for this pack specifically. null falls back to the item's. */
        maxQtyPerOrder: { type: Number, default: null, min: 1 }
    },
    { _id: true }
);

const foodSchema = new mongoose.Schema(
    {
        restaurantId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodRestaurant', required: true, index: true },
        /**
         * The manufactured product this listing is an offer of, when it is one.
         *
         * null means a standalone listing, which is every product that predates the
         * master catalogue and every genuinely one-off item. Nothing about an unlinked
         * listing changes, which is what makes this safe to roll out gradually rather
         * than behind a migration that has to succeed for everything at once.
         *
         * Search groups on this, so it is indexed alongside restaurantId: the query
         * that matters is "other sellers of the same product", not "all listings ever".
         */
        masterProductId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'FoodMasterProduct',
            default: null,
            index: true
        },
        categoryId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodCategory', index: true },
        categoryName: { type: String, trim: true, default: '' },
        name: { type: String, required: true, trim: true, index: true },
        description: { type: String, trim: true, default: '' },
        price: { type: Number, required: true, min: 0 },
        /** Compare-at / other-platform price for strikethrough UI. Existing items stay 0. */
        otherPrice: { type: Number, min: 0, default: 0 },
        variants: { type: [foodVariantSchema], default: [] },
        /**
         * The dish's primary image, kept as the first entry of [images].
         *
         * Retained as its own field rather than being derived: every existing
         * document has it, and the user app, admin list, share previews and push
         * payloads all read it. Dropping it would have meant a migration plus a
         * change in four consumers to gain nothing.
         */
        image: { type: String, trim: true, default: '' },

        /**
         * All images for the dish, primary first.
         *
         * Empty on existing documents, which is why every read falls back to
         * `image` rather than assuming this is populated.
         */
        images: { type: [String], default: [] },
        /**
         * Veg marking.
         *
         * 'None' is for products the veg/non-veg question does not apply to at all —
         * detergent, batteries, a phone charger. It is a third value rather than
         * making the field nullable because `foodType` feeds category resolution,
         * the pure-veg store check and the `isVeg` flag snapshotted onto every order
         * line; null would have to be interpreted at each of those sites, and the
         * one that guesses wrong labels a non-food product as non-veg in the app.
         *
         * The default stays 'Non-Veg' so nothing already catalogued changes meaning.
         */
        foodType: { type: String, enum: ['Veg', 'Non-Veg', 'None'], default: 'Non-Veg' },
        /**
         * HSN code for this product.
         *
         * A GST invoice for goods must carry one per line — a restaurant bill did
         * not, which is why nothing here had it. Kept as a string: codes are 4, 6 or
         * 8 digits and leading zeros are significant, so a Number would corrupt them.
         */
        hsnCode: { type: String, trim: true, default: '' },
        /**
         * Net quantity as a number plus its unit, alongside the free-text `packSize`.
         *
         * `packSize` stays because it is what the label actually says ("pack of 6",
         * "500 g + 20% extra") and it is what the app prints. But free text cannot be
         * compared, so it cannot answer "which of these is cheaper per 100 g" —
         * the question a grocery shopper is actually asking. These two fields are
         * what a price-per-unit sort reads.
         *
         * Null means unspecified, which is every product created before this.
         */
        netQuantity: { type: Number, default: null, min: 0 },
        netQuantityUnit: {
            type: String,
            enum: ['g', 'kg', 'ml', 'l', 'piece', null],
            default: null
        },
        /**
         * Legal Metrology (Packaged Commodities) Rules require an e-commerce listing
         * for a packaged good to show the manufacturer/packer, the country of origin
         * and the net quantity. None of it applied to a restaurant dish.
         */
        countryOfOrigin: { type: String, trim: true, default: '' },
        manufacturerName: { type: String, trim: true, default: '' },
        marketedByName: { type: String, trim: true, default: '' },
        /**
         * Whether this product can come back after delivery, and for how long.
         *
         * Defaults to false because that is the behaviour today — there is no return
         * flow at all — so every existing product keeps it. Perishables stay false;
         * sealed packaged goods and electronics are the ones a seller opts in.
         * `returnWindowHours` null means "use the platform default" once a platform
         * default exists.
         */
        isReturnable: { type: Boolean, default: false },
        returnWindowHours: { type: Number, default: null, min: 0 },
        /** Manufacturer, for the grocery listing where two sellers stock the same product. */
        brand: { type: String, trim: true, default: '' },
        /** What one unit is: "500 g", "1 L", "pack of 6". Free text, since packs are not standard. */
        packSize: { type: String, trim: true, default: '' },
        /**
         * The seller's own stock-keeping code.
         *
         * Indexed but deliberately not unique: sellers pick their own codes and
         * two of them will collide, so uniqueness could only ever be per-seller,
         * and enforcing it globally would reject a legitimate second seller.
         */
        sku: { type: String, trim: true, default: '', index: true },
        /**
         * Scanned barcode (EAN/UPC). Distinct from `sku`: a barcode identifies
         * the manufactured product, an SKU identifies the seller's shelf entry,
         * and searching by one must not silently match the other.
         */
        barcode: { type: String, trim: true, default: '', index: true },
        /**
         * Batch expiry. Null means non-perishable or simply not tracked — the
         * two are indistinguishable here and both mean "never flag this".
         *
         * Date, not string, so a range query can find what expires this week.
         */
        expiryDate: { type: Date, default: null, index: true },
        /**
         * Printed maximum retail price, shown struck through next to `price`.
         *
         * Kept separate from `otherPrice`, which is a compare-at price against
         * other platforms. Selling above MRP is illegal, so this one is a
         * constraint, not a marketing number, and conflating them would make
         * that check impossible to write.
         */
        mrp: { type: Number, min: 0, default: null },
        /**
         * GST percentage for this product. Groceries span 0/5/12/18, so the
         * single order-wide rate the food flow used is wrong here.
         *
         * `null` falls back to the order-wide rate in fee settings, which is
         * what every item created before this field existed does.
         */
        gstRate: { type: Number, min: 0, max: 100, default: null },
        isAvailable: { type: Boolean, default: true, index: true },
        /**
         * Units on hand. `null` means untracked — the item behaves exactly as it
         * did before inventory existed, which is what every already-created
         * document gets, so nothing needs a migration to keep selling.
         *
         * Tracked at item level, not per variant: a variant is a pack size, and
         * a seller counting "12 left" is counting the item.
         * ponytail: per-variant stock if sellers start listing sizes that
         * genuinely deplete independently.
         */
        stockQty: { type: Number, default: null, min: 0 },
        /** Below this, the item is flagged to the seller. `null` disables the flag. */
        lowStockThreshold: { type: Number, default: null, min: 0 },
        /** Cap per single order, so one buyer cannot clear the shelf. `null` = uncapped. */
        maxQtyPerOrder: { type: Number, default: null, min: 1 },
        /** Running average of per-dish ratings left by customers. */
        rating: { type: Number, default: 0, min: 0, max: 5 },
        totalRatings: { type: Number, default: 0, min: 0 },
        /** When set, item auto-restores to available after this time (server-side). */
        stockResumeAt: { type: Date, index: true },
        stockOffMode: {
            type: String,
            enum: ['manual', 'specific-time', 'next-business-day', 'custom-date-time'],
            default: undefined
        },
        isRecommended: { type: Boolean, default: false, index: true },
        preparationTime: { type: String, trim: true, default: '' },
        approvalStatus: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'approved', index: true },
        rejectionReason: { type: String, trim: true, default: '' },
        requestedAt: { type: Date },
        approvedAt: { type: Date },
        rejectedAt: { type: Date }
    },
    {
        collection: 'food_items',
        timestamps: true
    }
);

foodSchema.index({ restaurantId: 1, createdAt: -1 });
foodSchema.index({ approvalStatus: 1, createdAt: -1 });
foodSchema.index({ approvalStatus: 1, requestedAt: -1 });
foodSchema.index({ restaurantId: 1, approvalStatus: 1, createdAt: -1 });

export const FoodItem = mongoose.model('FoodItem', foodSchema);
