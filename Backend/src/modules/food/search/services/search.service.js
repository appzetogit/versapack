import { FoodRestaurant } from '../../restaurant/models/restaurant.model.js';
import { FoodItem } from '../../admin/models/food.model.js';
import { FoodCategory } from '../../admin/models/category.model.js';
import { unitPriceForProduct } from '../../shared/unitPrice.util.js';
import { FoodMasterProduct } from '../../admin/models/masterProduct.model.js';
import { resolveListingWithMaster } from '../../shared/masterProduct.resolve.js';
import mongoose from 'mongoose';

const RESTAURANT_SEARCH_SELECT = [
    'restaurantName',
    'restaurantNameNormalized',
    'cuisines',
    'profileImage',
    'coverImages',
    'estimatedDeliveryTime',
    'estimatedDeliveryTimeMinutes',
    'offer',
    'featuredDish',
    'featuredPrice',
    'rating',
    'totalRatings',
    'isAcceptingOrders',
    'status',
    'pureVegRestaurant',
    'createdAt',
    'location',
    'zoneId',
    'area',
    'city'
].join(' ');

const FOOD_MATCH_SELECT = '_id restaurantId name image';

const escapeRegex = (value = '') => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const toFiniteNumber = (value) => {
    if (value === undefined || value === null || value === '') return null;
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
};

const addDistanceScore = (restaurant, userLat, userLng) => {
    if (!restaurant?.location?.latitude || !restaurant?.location?.longitude) {
        return { ...restaurant, distanceScore: 999 };
    }

    const restaurantLat = Number(restaurant.location.latitude);
    const restaurantLng = Number(restaurant.location.longitude);
    if (!Number.isFinite(restaurantLat) || !Number.isFinite(restaurantLng)) {
        return { ...restaurant, distanceScore: 999 };
    }

    const dLat = (restaurantLat - userLat) * Math.PI / 180;
    const dLon = (restaurantLng - userLng) * Math.PI / 180;
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(userLat * Math.PI / 180) * Math.cos(restaurantLat * Math.PI / 180) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

    return { ...restaurant, distanceScore: 6371 * c };
};

/**
 * Unified Search Service
 * Searches for restaurants by name and also searches for food items,
 * returning matched restaurants with potential dish highlights.
 */
export const searchUnified = async (query = {}, options = {}) => {
    const {
        q,
        lat,
        lng,
        radiusKm = 20,
        categoryId,
        minRating,
        maxDeliveryTime,
        isVeg,
        page = 1,
        limit = 20,
        zoneId,
        strictZone
    } = query;

    const pageNumber = Math.max(parseInt(page, 10) || 1, 1);
    const limitNumber = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);
    const skip = (pageNumber - 1) * limitNumber;
    const term = String(q || '').trim();
    const regex = term ? new RegExp(escapeRegex(term), 'i') : null;
    const userLat = toFiniteNumber(lat);
    const userLng = toFiniteNumber(lng);
    const hasGeoSorting = userLat !== null && userLng !== null;
    const fetchLimit = Math.min(limitNumber * 3, 120);

    // 1. Initial Filter (approved status and basic conditions)
    const restaurantFilter = { status: 'approved' };

    if (zoneId && mongoose.Types.ObjectId.isValid(zoneId)) {
        restaurantFilter.zoneId = new mongoose.Types.ObjectId(zoneId);
    }

    if (isVeg === 'true') {
        restaurantFilter.pureVegRestaurant = true;
    }

    if (minRating) {
        restaurantFilter.rating = { $gte: parseFloat(minRating) };
    }

    if (maxDeliveryTime) {
        restaurantFilter.estimatedDeliveryTimeMinutes = { $lte: parseInt(maxDeliveryTime, 10) };
    }

    let restaurantDetailsMap = new Map();

    // 2. Handle Category Filtering (Restaurants don't have categoryId, FoodItems do)
    if (categoryId && mongoose.Types.ObjectId.isValid(categoryId)) {
        const catFoodItems = await FoodItem.find({
            categoryId: new mongoose.Types.ObjectId(categoryId),
            approvalStatus: 'approved'
        }).select('restaurantId').limit(fetchLimit * 4).lean();

        const catRestaurantIds = [...new Set(catFoodItems.map((food) => food.restaurantId.toString()))];
        if (catRestaurantIds.length > 0) {
            restaurantFilter._id = { $in: catRestaurantIds.map((id) => new mongoose.Types.ObjectId(id)) };
        } else {
            return {
                success: true,
                data: { restaurants: [], total: 0, page: pageNumber, limit: limitNumber }
            };
        }
    }

    // 3. Search Matching
    if (regex) {
        const matchedRestaurants = await FoodRestaurant.find({
            ...restaurantFilter,
            $or: [
                { restaurantName: { $regex: regex } },
                { cuisines: { $regex: regex } }
            ]
        })
            .select(RESTAURANT_SEARCH_SELECT)
            .sort({ rating: -1, createdAt: -1 })
            .limit(fetchLimit)
            .lean();

        matchedRestaurants.forEach((restaurant) => {
            restaurantDetailsMap.set(restaurant._id.toString(), { ...restaurant, matchType: 'restaurant' });
        });

        const foodFilters = { approvalStatus: 'approved' };
        if (isVeg === 'true') foodFilters.foodType = 'Veg';

        const matchedFoods = await FoodItem.find({
            ...foodFilters,
            name: { $regex: regex }
        })
            .select(FOOD_MATCH_SELECT)
            .sort({ createdAt: -1 })
            .limit(fetchLimit)
            .lean();

        const matchedFoodsByRestaurant = matchedFoods.reduce((acc, food) => {
            const restaurantId = String(food.restaurantId || '');
            if (restaurantId && !acc.has(restaurantId)) {
                acc.set(restaurantId, food);
            }
            return acc;
        }, new Map());

        const remainingIds = Array.from(matchedFoodsByRestaurant.keys()).filter((id) => !restaurantDetailsMap.has(id));
        if (remainingIds.length > 0) {
            const rsForFoods = await FoodRestaurant.find({
                ...restaurantFilter,
                _id: { $in: remainingIds.map((id) => new mongoose.Types.ObjectId(id)) }
            })
                .select(RESTAURANT_SEARCH_SELECT)
                .limit(fetchLimit)
                .lean();

            rsForFoods.forEach((restaurant) => {
                const matchedFood = matchedFoodsByRestaurant.get(restaurant._id.toString());
                restaurantDetailsMap.set(restaurant._id.toString(), {
                    ...restaurant,
                    matchType: 'food',
                    matchedDish: matchedFood?.name,
                    matchedDishImage: matchedFood?.image,
                    matchedDishId: matchedFood?._id
                });
            });
        }
    } else {
        const allMatching = await FoodRestaurant.find(restaurantFilter)
            .select(RESTAURANT_SEARCH_SELECT)
            .sort({ rating: -1, createdAt: -1 })
            .limit(fetchLimit)
            .lean();

        allMatching.forEach((restaurant) => {
            restaurantDetailsMap.set(restaurant._id.toString(), restaurant);
        });
    }

    let results = Array.from(restaurantDetailsMap.values());

    if (hasGeoSorting && results.length > 0) {
        results = results
            .map((restaurant) => addDistanceScore(restaurant, userLat, userLng))
            .sort((a, b) => (a.distanceScore || 999) - (b.distanceScore || 999));
    }

    const finalResult = {
        success: true,
        data: {
            restaurants: results.slice(skip, skip + limitNumber),
            total: results.length,
            page: pageNumber,
            limit: limitNumber,
            zoneFiltered: !!(zoneId && mongoose.Types.ObjectId.isValid(zoneId))
        }
    };

    const shouldSkipZoneFallback =
        strictZone === true ||
        strictZone === 'true' ||
        !!(categoryId && mongoose.Types.ObjectId.isValid(categoryId));

    if (
        !shouldSkipZoneFallback &&
        results.length === 0 &&
        zoneId &&
        mongoose.Types.ObjectId.isValid(zoneId)
    ) {
        const fallbackResults = await searchUnified({ ...query, zoneId: null }, options);
        if (fallbackResults.data.total > 0) {
            fallbackResults.data.wasFallback = true;
            return fallbackResults;
        }
    }

    return finalResult;
};

// netQuantity/netQuantityUnit ride along with packSize because a results grid is
// exactly where price-per-unit is compared, and packSize alone is free text that
// cannot be divided by.
const PRODUCT_SEARCH_SELECT =
    '_id restaurantId masterProductId name brand packSize netQuantity netQuantityUnit image images price otherPrice mrp categoryId categoryName foodType rating totalRatings isAvailable stockQty maxQtyPerOrder variants';

const PRODUCT_SEARCH_PROJECTION = {
    ...Object.fromEntries(
        PRODUCT_SEARCH_SELECT.split(' ').filter(Boolean).map((field) => [field, 1]),
    ),
    // Computed by the $group stage rather than read off the document, so it has to
    // be named here or the projection derived from the field list above drops it.
    inStockNearby: 1,
};

/**
 * Product search: a grid of things you can buy.
 *
 * searchUnified answers a different question and still exists for the food
 * apps: it rolls dish matches up into the restaurant that sells them and always
 * returns a restaurant list. Someone shopping for groceries searches "milk" and
 * means the product, not a list of shops that stock it, so this returns items
 * and names the seller on each one.
 *
 * ponytail: regex, not a text index. It matches prefixes and mid-word, which is
 * what a shopper typing "mil" expects and what $text does not do, and the scan
 * is bounded to the sellers serving one zone. Revisit if a zone's catalog grows
 * past the point where that scan is cheap.
 */
export const searchProducts = async (query = {}, sellerDistanceById = null) => {
    const { q, categoryId, zoneId, storeId, nearSellerIds, isVeg, inStockOnly, page = 1, limit = 20 } = query;

    const pageNumber = Math.max(parseInt(page, 10) || 1, 1);
    const limitNumber = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);
    const skip = (pageNumber - 1) * limitNumber;

    const term = String(q || '').trim();
    const regex = term ? new RegExp(escapeRegex(term), 'i') : null;

    // Only sellers that are live and serving this zone. Resolved first so the
    // product query can never surface something nobody can actually deliver --
    // the old search filtered the two queries independently, so a dish could
    // come back from a seller the zone filter had already excluded.
    const sellerFilter = { status: 'approved' };
    if (zoneId && mongoose.Types.ObjectId.isValid(zoneId)) {
        sellerFilter.zoneId = new mongoose.Types.ObjectId(zoneId);
    }

    const sellers = await FoodRestaurant.find(sellerFilter)
        .select('restaurantName profileImage rating isAcceptingOrders estimatedDeliveryTime estimatedDeliveryTimeMinutes zoneId')
        .lean();

    if (sellers.length === 0) {
        return { products: [], total: 0, page: pageNumber, limit: limitNumber };
    }

    const sellerById = new Map(sellers.map((seller) => [String(seller._id), seller]));

    // Scoped to one store when the caller names it, which is the quick-commerce path:
    // the customer is assigned a dark store by distance and shops that shelf, so
    // showing them a product another store carries is showing them something they
    // cannot buy. Without storeId this falls back to every store serving the zone,
    // which is what a marketplace seller's catalogue still needs.
    //
    // Honoured only when that store is among the ones already resolved for this zone.
    // The id arrives from the client, so taking it at face value would let a caller
    // read the catalogue of a store that is unapproved or serves somewhere else --
    // the zone and status filters above would simply be skipped.
    const requestedStoreId =
        storeId && mongoose.Types.ObjectId.isValid(String(storeId)) ? String(storeId) : null;
    const scopedStoreId =
        requestedStoreId && sellerById.has(requestedStoreId)
            ? new mongoose.Types.ObjectId(requestedStoreId)
            : null;

    // Additive to scopedStoreId, not a replacement: a customer gets at most one dark
    // store by distance, but every marketplace seller whose own SellerZone radius
    // reaches them -- these are two different sellers-in-range mechanisms, resolved
    // by resolveStoreFromLocationHeaders (search.controller.js) and merged here.
    const nearSellerIdList = typeof nearSellerIds === 'string' && nearSellerIds
        ? nearSellerIds.split(',')
        : [];
    const inRangeSellerObjectIds = nearSellerIdList
        .filter((id) => mongoose.Types.ObjectId.isValid(id) && sellerById.has(id))
        .map((id) => new mongoose.Types.ObjectId(id));

    const explicitRestaurantIds = [
        ...(scopedStoreId ? [scopedStoreId] : []),
        ...inRangeSellerObjectIds,
    ];

    const productFilter = {
        restaurantId: explicitRestaurantIds.length
            ? { $in: explicitRestaurantIds }
            : { $in: sellers.map((seller) => seller._id) },
        approvalStatus: 'approved'
    };

    if (regex) {
        // Brand is searched too: "amul" is how people look for a product they
        // cannot spell the rest of.
        productFilter.$or = [{ name: { $regex: regex } }, { brand: { $regex: regex } }];
    }
    if (categoryId && mongoose.Types.ObjectId.isValid(categoryId)) {
        productFilter.categoryId = new mongoose.Types.ObjectId(categoryId);
    }
    if (isVeg === 'true' || isVeg === true) {
        productFilter.foodType = 'Veg';
    }
    if (inStockOnly === 'true' || inStockOnly === true) {
        productFilter.isAvailable = { $ne: false };
    }

    // Ranked, paged and counted by the database in one pass.
    //
    // This used to read 500 documents and rank them in Node, which quietly
    // capped the catalogue: past 500 matches the rest were unreachable and
    // `total` lied about how many existed. It also shipped 500 rows to return
    // 20. A shopper on a phone pays for both.
    //
    // Out of stock sinks rather than disappearing: someone searching for
    // something we carry but cannot sell today is better told that than shown
    // an empty grid.
    const lowerTerm = term.toLowerCase();
    const scoreFor = (field) => {
        if (!lowerTerm) return 0;
        const at = { $indexOfCP: [{ $toLower: { $ifNull: [`$${field}`, ''] } }, lowerTerm] };
        return {
            $switch: {
                branches: [
                    { case: { $eq: [{ $toLower: { $ifNull: [`$${field}`, ''] } }, lowerTerm] }, then: 100 },
                    { case: { $eq: [at, 0] }, then: 50 },
                    { case: { $gt: [at, -1] }, then: 20 },
                ],
                default: 0,
            },
        };
    };

    const [agg] = await FoodItem.aggregate([
        { $match: productFilter },
        {
            $addFields: {
                _score: {
                    $add: [
                        scoreFor('name'),
                        // Brand matches rank below name matches for the same word.
                        { $multiply: [scoreFor('brand'), 0.5] },
                        { $cond: [{ $ne: ['$isAvailable', false] }, 10, 0] },
                        { $min: [{ $ifNull: ['$rating', 0] }, 5] },
                    ],
                },
            },
        },
        // Narrowed before the sort and group below, not after.
        //
        // $group carries whole documents through `$first: '$$ROOT'`, and an
        // aggregation stage has 100MB to work in. Dropping to the fields the response
        // actually returns keeps both the sort and the group working on rows a
        // fraction of the size, which is the difference between this scaling with the
        // catalogue and falling over on a large zone.
        { $project: { ...PRODUCT_SEARCH_PROJECTION, _score: 1 } },
        // _id breaks ties so paging cannot repeat or skip a row between requests.
        { $sort: { _score: -1, _id: 1 } },
        // One row per PRODUCT, not per store's listing of it.
        //
        // The same tub of butter is a separate row in every dark store that carries
        // it, so without this a search returns it once per store and one product
        // fills the page. Grouping on masterProductId collapses them to the
        // best-ranked listing.
        //
        // What comes out of the group is deliberately NOT a seller count and a
        // cheapest price. That pair answers "who sells this and for how much", which
        // is the question on a marketplace of independent shops. These stores are all
        // ours and price the same, so the only thing a shopper can actually act on is
        // whether it is on a shelf that can reach them in ten minutes.
        //
        // Unlinked listings group on their own _id, so anything not yet in the master
        // catalogue stays exactly as it was. $first is meaningful because the $sort
        // above already ran, and that sort scores in-stock listings above out-of-stock
        // ones -- so where one nearby store has it and another does not, the row that
        // survives is the one the customer can actually buy.
        {
            $group: {
                _id: { $ifNull: ['$masterProductId', '$_id'] },
                doc: { $first: '$$ROOT' },
                // True when at least one store in range can sell it right now.
                // stockQty null means untracked, which is sellable, not empty.
                inStockNearby: {
                    $max: {
                        $cond: [
                            {
                                $and: [
                                    { $ne: ['$isAvailable', false] },
                                    {
                                        $or: [
                                            { $eq: ['$stockQty', null] },
                                            { $gt: ['$stockQty', 0] },
                                        ],
                                    },
                                ],
                            },
                            1,
                            0,
                        ],
                    },
                },
            },
        },
        {
            $replaceRoot: {
                newRoot: {
                    $mergeObjects: [
                        '$doc',
                        { inStockNearby: { $eq: ['$inStockNearby', 1] } },
                    ],
                },
            },
        },
        // $group does not preserve order, so the ranking has to be reapplied.
        { $sort: { _score: -1, _id: 1 } },
        {
            $facet: {
                items: [
                    { $skip: skip },
                    { $limit: limitNumber },
                    // Derived from the same field list the find() used, so the
                    // two cannot drift and the page stays small on mobile data.
                    { $project: PRODUCT_SEARCH_PROJECTION },
                ],
                // Counted after grouping, so `total` is the number of products a
                // shopper can page through rather than the number of listings behind
                // them — otherwise the last pages come back empty.
                total: [{ $count: 'value' }],
            },
        },
    ]);

    const products = agg?.items || [];
    const total = agg?.total?.[0]?.value || 0;

    // Master rows for the page only — at most `limit` of them, fetched in one query
    // rather than joined in the pipeline, so an unlinked catalogue costs nothing.
    const masterIds = [
        ...new Set(products.map((p) => String(p.masterProductId || '')).filter(Boolean)),
    ];
    const masterById = masterIds.length
        ? new Map(
            (await FoodMasterProduct.find({ _id: { $in: masterIds } }).lean()).map((m) => [
                String(m._id),
                m,
            ]),
        )
        : new Map();

    const pageItems = products.map((row) => {
        // Identity from the master, price and stock from this seller's listing.
        const product = resolveListingWithMaster(
            row,
            masterById.get(String(row.masterProductId || '')),
        );
        const seller = sellerById.get(String(product.restaurantId));
        return {
            ...product,
            inStock: product.isAvailable !== false,
            // null for anything without a recorded net quantity, which the grid must
            // render as absent rather than as a zero price.
            unitPrice: unitPriceForProduct(product),
            // Whether a store that can reach this customer has it on the shelf now.
            // The row itself may still be the out-of-stock one if nothing nearby has
            // it, which is why this is separate from `inStock` above.
            inStockNearby: row.inStockNearby === true,
            // Debug/QA field, not authoritative: present only when this seller was
            // matched via a SellerZone radius check for this request. Absent (not
            // null) for a scoped dark store or an unscoped catalog, since "distance
            // from user" isn't a claim being made there.
            ...(sellerDistanceById && Object.prototype.hasOwnProperty.call(sellerDistanceById, String(product.restaurantId))
                ? { distanceFromUser: sellerDistanceById[String(product.restaurantId)] }
                : {}),
            seller: seller
                ? {
                    _id: seller._id,
                    name: seller.restaurantName || '',
                    image: seller.profileImage || '',
                    rating: seller.rating || 0,
                    isAcceptingOrders: seller.isAcceptingOrders !== false,
                    estimatedDeliveryTime: seller.estimatedDeliveryTime || '',
                    estimatedDeliveryTimeMinutes: seller.estimatedDeliveryTimeMinutes ?? null
                }
                : null
        };
    });

    return {
        products: pageItems,
        total,
        page: pageNumber,
        limit: limitNumber,
        // No silent zone fallback here, unlike searchUnified. Widening the
        // search to sellers who cannot reach this address just builds a cart
        // that checkout will refuse.
        zoneFiltered: !!(zoneId && mongoose.Types.ObjectId.isValid(zoneId))
    };
};

/**
 * Fetch Admin-only categories
 */
export const getAdminCategories = async (query = {}) => {
    const filter = {
        isActive: true,
        isApproved: true,
        $or: [
            { restaurantId: { $exists: false } },
            { restaurantId: null },
            { restaurantId: { $eq: undefined } }
        ]
    };

    if (query.zoneId && mongoose.Types.ObjectId.isValid(query.zoneId)) {
        filter.$or = [
            { zoneId: new mongoose.Types.ObjectId(query.zoneId) },
            { zoneId: { $exists: false } },
            { zoneId: null }
        ];
    }

    const categories = await FoodCategory.find(filter).sort({ sortOrder: 1, name: 1 }).lean();
    return categories;
};
