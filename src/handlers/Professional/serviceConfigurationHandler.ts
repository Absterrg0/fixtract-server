import { Request, Response } from 'express';
import ServiceConfiguration from '../../models/serviceConfiguration';
import { withArticle47ProfessionalQuestion, resolveArticle47Classification } from '../../utils/vatManagement';
import { contentLocaleOf, loadContentTranslations } from '../../utils/contentTranslation/localize';
import { collectServiceConfigurationTexts } from '../../utils/contentTranslation/texts';

/**
 * Translations of the catalogue texts in a response, for the project wizard.
 * The original values stay in the response: they are what a project stores.
 */
const withTranslations = async (req: Request, texts: string[]) => {
    const contentTranslations = await loadContentTranslations(texts, contentLocaleOf(req));
    return contentTranslations ? { contentTranslations } : {};
};

/**
 * Get service configuration for professional based on category, service, and area of work
 * @route GET /api/professional/service-configuration
 */
export const getServiceConfigurationForProfessional = async (req: Request, res: Response) => {
    try {
        const { category, service, areaOfWork, country = 'BE' } = req.query as any;

        if (!category || !service) {
            return res.status(400).json({
                success: false,
                message: 'Category and service are required'
            });
        }

        const filter: any = {
            category,
            service,
            isActive: true,
            activeCountries: country
        };

        if (areaOfWork && areaOfWork !== 'Not applicable') {
            filter.areaOfWork = areaOfWork;
        }

        const configuration = await ServiceConfiguration.findOne(filter)
            .select('category service areaOfWork pricingModel pricingOptions certificationRequired requiredCertifications projectTypes professionalInputFields includedItems extraOptions conditionsAndWarnings activeCountries vatManagement');

        if (!configuration) {
            return res.status(404).json({
                success: false,
                message: 'Service configuration not found for the selected options'
            });
        }

        // Build pricingModels for backward compatibility with Step1 dropdown
        // Prefer structured pricingOptions; fall back to parsing legacy pricingModel string
        const configObj: any = configuration.toObject();
            if (configObj.vatManagement) {
            const vatManagement = configObj.vatManagement;
            configObj.vatManagement = {
                enabled: vatManagement.enabled,
                article47Classification: resolveArticle47Classification(vatManagement.article47Classification),
                professionalVatQuestions: withArticle47ProfessionalQuestion({
                    ...vatManagement,
                    article47Classification: resolveArticle47Classification(vatManagement.article47Classification),
                }),
            };
        }
        let pricingModels: string[] = [];
        if (configObj.pricingOptions && configObj.pricingOptions.length > 0) {
            pricingModels = configObj.pricingOptions.map((o: any) => o.name);
        } else if (configObj.pricingModel) {
            pricingModels = configObj.pricingModel
                .split(/\s+or\s+/i)
                .map((m: string) => m.trim())
                .filter(Boolean);
        }

        res.status(200).json({
            success: true,
            data: {
                ...configObj,
                pricingModels, // Array of pricing option names for Step1 dropdown
                pricingOptions: configObj.pricingOptions || [] // Structured options for Step2
            },
            ...(await withTranslations(req, [...collectServiceConfigurationTexts(configObj), ...pricingModels]))
        });
    } catch (error: any) {
        res.status(500).json({
            success: false,
            message: "We couldn't load the service configuration. Please try again.",
        });
    }
};

/**
 * Get dynamic fields for a service (what the professional needs to fill)
 * @route GET /api/professional/service-configuration/dynamic-fields
 */
export const getDynamicFieldsForService = async (req: Request, res: Response) => {
    try {
        const { category, service, areaOfWork, country = 'BE' } = req.query as any;

        if (!category || !service) {
            return res.status(400).json({
                success: false,
                message: 'Category and service are required'
            });
        }

        const filter: any = {
            category,
            service,
            isActive: true,
            activeCountries: country
        };

        if (areaOfWork && areaOfWork !== 'Not applicable') {
            filter.areaOfWork = areaOfWork;
        }

        const configuration = await ServiceConfiguration.findOne(filter).select('professionalInputFields projectTypes');

        if (!configuration) {
            return res.status(404).json({
                success: false,
                message: 'Service configuration not found'
            });
        }

        res.status(200).json({
            success: true,
            data: {
                professionalInputFields: configuration.professionalInputFields,
                projectTypes: configuration.projectTypes
            },
            ...(await withTranslations(req, collectServiceConfigurationTexts(configuration.toObject())))
        });
    } catch (error: any) {
        res.status(500).json({
            success: false,
            message: "We couldn't load the service fields. Please try again.",
        });
    }
};

/**
 * Get categories available for professionals
 * @route GET /api/professional/categories
 */
export const getCategoriesForProfessional = async (req: Request, res: Response) => {
    try {
        const { country = 'BE' } = req.query as any;

        const categories = await ServiceConfiguration.distinct('category', {
            isActive: true,
            activeCountries: country
        });

        res.status(200).json({
            success: true,
            data: categories.sort()
        });
    } catch (error: any) {
        res.status(500).json({
            success: false,
            message: "We couldn't load the categories. Please try again.",
        });
    }
};

/**
 * Get services by category for professionals
 * @route GET /api/professional/services/:category
 */
export const getServicesByCategoryForProfessional = async (req: Request, res: Response) => {
    try {
        const { category } = req.params;
        const { country = 'BE' } = req.query as any;

        const services = await ServiceConfiguration.distinct('service', {
            category,
            isActive: true,
            activeCountries: country
        });

        res.status(200).json({
            success: true,
            data: services.sort()
        });
    } catch (error: any) {
        res.status(500).json({
            success: false,
            message: "We couldn't load the services. Please try again.",
        });
    }
};

/**
 * Get areas of work for a service
 * @route GET /api/professional/areas-of-work
 */
export const getAreasOfWork = async (req: Request, res: Response) => {
    try {
        const { category, service, country = 'BE' } = req.query as any;

        if (!category || !service) {
            return res.status(400).json({
                success: false,
                message: 'Category and service are required'
            });
        }

        const areasOfWork = await ServiceConfiguration.distinct('areaOfWork', {
            category,
            service,
            isActive: true,
            activeCountries: country
        });

        // Filter out null/undefined values
        const validAreas = areasOfWork.filter(area => area);

        res.status(200).json({
            success: true,
            data: validAreas.sort(),
            ...(await withTranslations(req, validAreas))
        });
    } catch (error: any) {
        res.status(500).json({
            success: false,
            message: "We couldn't load the areas of work. Please try again.",
        });
    }
};
